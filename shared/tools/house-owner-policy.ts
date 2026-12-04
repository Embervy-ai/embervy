/** Ownership decisions have no filesystem or privilege side effects. */
import type { RootSystemService } from "./house-owner-service";
export interface Entry {
  // Base64 of a relative pathname's bytes; the empty string denotes the house.
  path: string;
  uid: number;
  gid: number;
  mode: number;
  dev: number;
  ino: number;
  directory: boolean;
  symlink: boolean;
  nlink: number;
}
export interface Change { before: Entry; uid: number; gid: number }
export interface Plan {
  action: "apply" | "noop" | "refuse";
  reason: string;
  changes: Change[];
  blocked: Entry[];
}
export function planRepair(euid: number, service: RootSystemService, root: Entry,
  user: string | null, group: string | null, entries: Entry[], leftovers = 0): Plan {
  const result = (action: Plan["action"], reason: string): Plan => ({ action, reason, changes: [], blocked: [] });
  if (euid !== 0) return result("refuse", "Only root may apply ownership repairs.");
  if (root.uid !== 0 && user !== null) return result("refuse", "The house owner has an existing account; ownership may be intentional. Nothing changed.");
  if (service.status !== "confirmed") return result("refuse", `Root system service not established: ${service.reason} Nothing changed.`);
  // leftovers: entries below a root-owned house whose uid has no account. Reporting success there would hide an unfinished repair.
  if (root.uid === 0 && leftovers > 0) return result("refuse", `The house directory already belongs to root, but ${leftovers} entries below it have a uid or gid without an account. This tool does not change them in this state. If an apply of an earlier version was interrupted, run back <timestamp> for that run and then apply again; otherwise a person must decide. Nothing changed.`);
  if (root.uid === 0) return result("noop", "nothing to do: the house directory already belongs to root.");
  const plan = result("apply", "Repair orphaned ownership inside the house only; parents are never changed.");
  for (const before of entries) {
    if (before.dev !== root.dev) continue;
    const uid = before.uid === root.uid ? 0 : before.uid;
    const gid = group === null && before.gid === root.gid ? 0 : before.gid;
    if (uid === before.uid && gid === before.gid) continue;
    // Never create a privileged root executable or silently clear privilege bits.
    // Hard links may name an inode outside the tree, so those are left for a person to decide too.
    if ((before.mode & 0o6000) || (!before.directory && !before.symlink && before.nlink > 1)) {
      plan.blocked.push(before);
    } else plan.changes.push({ before, uid, gid });
  }
  // The house directory's owner is what authorizes apply. Change it last, so an
  // interrupted run leaves a state that the next apply recognizes and finishes.
  plan.changes.sort((a, b) => Number(a.before.path === "") - Number(b.before.path === ""));
  return plan;
}
export function sameEntry(a: Entry, b: Entry): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid
    && a.nlink === b.nlink && a.directory === b.directory && a.symlink === b.symlink;
}
export function canRestore(change: Change, now: Entry): boolean {
  return now.dev === change.before.dev && now.ino === change.before.ino && now.uid === 0
    && now.uid === change.uid && now.gid === change.gid && now.mode === change.before.mode
    && now.nlink === change.before.nlink && now.directory === change.before.directory
    && now.symlink === change.before.symlink && !(now.mode & 0o6000);
}
export interface RepairIO {
  save(changes: Change[]): string; // Must finish durable journal creation before returning.
  stat(entry: Entry): Entry;
  chown(entry: Entry, uid: number, gid: number): void; // lchown, not chown
  scan(): Entry[];
}
export function executeRepair(plan: Plan, root: Entry, io: RepairIO) {
  if (plan.action !== "apply") return { code: plan.action === "noop" ? 0 : 1, changed: 0, failed: 0, remaining: 0, journal: "" };
  const journal = io.save(plan.changes); // Failure here cannot mutate house ownership.
  let changed = 0, failed = 0;
  for (const change of plan.changes) {
    try {
      // The house directory keeps its orphan owner unless everything before it succeeded:
      // that owner is what lets the next apply recognize and finish the work.
      if (change.before.path === "" && failed > 0) { failed++; continue; }
      if (!sameEntry(change.before, io.stat(change.before))) { failed++; continue; }
      io.chown(change.before, change.uid, change.gid);
      changed++;
    } catch { failed++; }
  }
  try {
    const after = io.scan();
    const remaining = after.filter(e => e.uid === root.uid).length;
    const house = after.find(e => e.path === "");
    return { code: house?.uid === 0 && remaining === 0 && failed === 0 && plan.blocked.length === 0 ? 0 : 1,
      changed, failed, remaining, journal };
  } catch {
    // Keep the rollback location in the summary even when final verification fails.
    return { code: 1, changed, failed: failed + 1, remaining: -1, journal };
  }
}
export function executeBack(changes: Change[], io: Pick<RepairIO, "stat" | "chown">) {
  let restored = 0, skipped = 0, failed = 0;
  // Reverse order: with the house last in the list it is restored first, so an
  // interrupted back also leaves a state that apply recognizes.
  for (const change of [...changes].reverse()) {
    try {
      const current = io.stat(change.before);
      if (!canRestore(change, current)) { skipped++; continue; }
      io.chown(current, change.before.uid, change.before.gid);
      restored++;
    } catch { failed++; }
  }
  return { restored, skipped, failed, code: failed ? 1 : 0 };
}
/** Entries whose uid or gid is non-root and has no account or group. */
export function accountless(entries: Entry[], lookup: (db: "passwd" | "group", id: number) => string | null): number {
  return entries.filter(e => (e.uid !== 0 && lookup("passwd", e.uid) === null) || (e.gid !== 0 && lookup("group", e.gid) === null)).length;
}
export interface OwnershipFinding {
  id: string; group: string; label: string; status: "WARN" | "SKIP"; detail: string; fix?: string;
}
export function ownershipFindings(service: RootSystemService,
  entries: Array<{ path: string; uid: number; mode: number; account: string | null }>, home: string): OwnershipFinding[] {
  const out: OwnershipFinding[] = [];
  const orphan = entries.find(e => e.uid !== 0 && e.account === null);
  const named = entries.find(e => e.uid !== 0 && e.account !== null);
  const describe = (e: typeof entries[number]) => `${JSON.stringify(e.path)}: uid ${e.uid}, mode ${(e.mode & 0o7777).toString(8).padStart(4, "0")}`;
  if (service.status !== "confirmed") out.push({ id: "health.owner.service", group: "Health", label: "House service evidence", status: "SKIP",
    detail: `${service.status === "unknown" ? "could not establish how this house runs" : "Root system service not established"}: ${service.reason}` });
  if (orphan && service.status === "confirmed") {
    out.push({ id: "health.owner.orphan", group: "Health", label: "Orphaned house ownership", status: "WARN",
      detail: `${describe(orphan)} has no account; app unit ${JSON.stringify(service.unit)} is a root system service. A future account could own code run as root.`,
      fix: `Inspect with bun '${(home + "/shared/tools/house-owner-repair.ts").replace(/'/g, "'\\''")}' check. Repair is manual and only covers an orphan-owned house, not its parents.` });
  }
  // Stay silent only where the evidence shows a non-root account running the house (user scope, or a
  // unit with its own User): that is the ordinary arrangement. Unknown evidence keeps the warning.
  const ownAccountRuns = service.scope === "user" || (!!service.user && service.user !== "root");
  if (named && !ownAccountRuns) out.push({ id: "health.owner.account", group: "Health", label: "Non-root house ownership", status: "WARN",
    detail: `${describe(named)} belongs to an existing account; this may be intentional. Review the service ownership policy.` });
  return out;
}

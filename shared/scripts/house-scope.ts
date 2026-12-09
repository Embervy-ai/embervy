// Shared owner binding and command text for house documents and installer callers.
export const HOUSE_RUN = "/usr/local/libexec/embervy-house-run";
export type HouseOwner = { user: string; home: string; gid?: number } & (
  | { scope: "system"; uid?: number }
  | { scope: "user"; uid: number }
);
export const ROOT_OWNER: HouseOwner = { user: "root", home: "/root", scope: "system" };
export let HOUSE_OWNER: HouseOwner = ROOT_OWNER;

// Only internal callers can select an owner; installer state has no owner setting.
export function useHouseOwner(owner: HouseOwner): void {
  if (!/^[a-z_][a-z0-9_-]*$/.test(owner.user) || !/^\/[A-Za-z0-9._/-]+$/.test(owner.home)
    || (owner.user !== "root" && owner.uid === 0)
    || (owner.user === "root" && owner.scope !== "system")
    || ((owner.scope === "user" || owner.user !== "root") && (!Number.isInteger(owner.uid) || owner.uid! < 0))) {
    throw new Error("Invalid house owner.");
  }
  HOUSE_OWNER = { ...owner };
}
// Renderers can retain their house's owner even after another house is bound.
function serviceText(command: string, args: (string | HouseOwner)[]): string {
  const owner = typeof args[0] === "object" ? args.shift() as HouseOwner : HOUSE_OWNER;
  return [command, ...(owner.scope === "user" ? ["--user"] : []), ...args].join(" ");
}
export function systemctlText(...args: string[]): string;
export function systemctlText(owner: HouseOwner, ...args: string[]): string;
export function systemctlText(...args: (string | HouseOwner)[]): string { return serviceText("systemctl", args); }
export function journalctlText(...args: string[]): string;
export function journalctlText(owner: HouseOwner, ...args: string[]): string;
export function journalctlText(...args: (string | HouseOwner)[]): string { return serviceText("journalctl", args); }

export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
export function houseCommand(cmd: string[], owner: Omit<HouseOwner, "uid"> & { uid?: number } = HOUSE_OWNER, interactive = false): string[] {
  if (owner.user === "root") return cmd;
  if (owner.scope === "user") return [HOUSE_RUN, owner.user, interactive ? "pty" : "pipe", "--", ...cmd];
  // Preserve the established non-sandbox entry byte for byte.
  const environment = [`HOME=${owner.home}`, `USER=${owner.user}`, `LOGNAME=${owner.user}`, "SHELL=/bin/bash",
    `TMUX_TMPDIR=${owner.home}`, "LANG=C.UTF-8",
    `PATH=${owner.home}/.bun/bin:${owner.home}/.local/bin:/usr/local/bin:/usr/bin:/bin`];
  return ["runuser", "-u", owner.user, "--", "/usr/bin/setpriv", "--no-new-privs", "--", "env", "-i", "-C", "/", ...environment,
    `XDG_RUNTIME_DIR=/run/user/${owner.uid}`, `DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/${owner.uid}/bus`, ...cmd];
}
/** Pasted root-terminal instructions use the same entry, with a PTY, never a fallback.
 * Cards can be rendered offline without a bound server UID; resolve it on that server. */
export function houseInteractiveText(cmd: string[], owner: Omit<HouseOwner, "uid"> & { uid?: number } = HOUSE_OWNER): string {
  return houseCommand(cmd, owner, true).map(arg => owner.scope === "user" && /^(?:[A-Za-z0-9_./:=@+-]+|\{\{[A-Z_]+\}\})$/.test(arg) ? arg : shellQuote(arg)).join(" ");
}

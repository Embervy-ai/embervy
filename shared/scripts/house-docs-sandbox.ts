import { HOUSE_OWNER, type HouseOwner, systemctlText, journalctlText, houseInteractiveText } from "./house-scope";

export function sandboxTmuxText(session: string, socket: string, owner: Omit<HouseOwner, "uid"> & { uid?: number } = HOUSE_OWNER): string {
  return houseInteractiveText(["tmux", "-L", socket, "attach", "-t", session, "-r"], owner);
}

export const sandboxEmergencyAccess = "The `embervy-rescue` line in `/root/.ssh/authorized_keys` is your user's emergency access to the server. You cannot read or change that file. If your user wants it changed, they do it themselves as root.";

export function sandboxSection(house: string, owner: HouseOwner = HOUSE_OWNER): string {
  if (owner.scope !== "user") return "";
  return `

## You run in a sandbox

This house runs as the Linux user \`${owner.user}\`, without sudo. Your home is \`${owner.home}\`, your house is \`${house}\`. Inside the house you can change everything. Outside it you cannot: no system packages, no files under \`/etc\` or \`/root\`, no other house on this server, and not the tunnel that connects your app to the internet. That tunnel belongs to root and keeps running without you.

Your user has fixed limits for memory, processes and CPU time, set when the house was built; \`system-helper.sh facts\` shows them.

Your services are your own: \`systemctl --user\` and \`journalctl --user\` work for them, plain \`systemctl\` and \`journalctl\` for system services do not.

Four things the server does for you when you ask: \`bash ${house}/shared/scripts/system-helper.sh facts\` returns numbers about disk, memory and the tunnel; \`free-space\` trims the system journal and the package cache; \`refresh-packages\` installs pending updates, at most once a day; \`restart-tunnel\` restarts your own tunnel. They take no arguments and do nothing else.

When something else needs root (a reboot, a new system package, anything outside this list), tell your user what you need and the exact command. They can sign in as root with the rescue line on their house card.`;
}

export function ownerHandbookTemplate(template: string, owner: HouseOwner = HOUSE_OWNER, session = "{{TMUX}}"): string {
  const scoped = template.replace("systemctl restart {{APP_UNIT}}", `${systemctlText(owner, "restart")} {{APP_UNIT}}`)
    .replace("journalctl -u <service>", journalctlText(owner, "-u", "<service>"));
  return owner.scope === "user" ? scoped.replace("wrangler stores and refreshes it for root.", "wrangler stores and refreshes it in your own home.")
    .replace("The system services are listed in the map", "The user services are listed in the map")
    + `\n\nFrom a root terminal, your user can watch your session read-only through a short-lived system unit with the house manager's protections (detach with Ctrl-B, then D). The root-owned entry helper reads the installed policy and gives the command a fresh pseudoterminal. This does not enable terminal input:\n\n\`\`\`sh\n${sandboxTmuxText(session, "{{TMUX_SOCKET}}", owner)}\n\`\`\`\n` : scoped;
}

import { expect, test } from "bun:test";
import { HOUSE_OWNER, ROOT_OWNER, useHouseOwner, systemctlText, journalctlText, houseCommand, houseInteractiveText, shellQuote } from "./house-scope";

const sandbox = { user: "sample", home: "/home/sample", uid: 1001, scope: "user" as const };

test("owner command text uses the live binding or the explicit retained owner", () => {
  const original = HOUSE_OWNER;
  try {
    useHouseOwner(sandbox);
    expect(systemctlText("status", "sample-app")).toBe("systemctl --user status sample-app");
    expect(journalctlText("-u", "sample-app")).toBe("journalctl --user -u sample-app");
    const retained = HOUSE_OWNER;
    useHouseOwner(ROOT_OWNER);
    expect(systemctlText("status", "sample-app")).toBe("systemctl status sample-app");
    expect(journalctlText(retained, "-u", "sample-app")).toBe("journalctl --user -u sample-app");
    expect(systemctlText(retained, "status", "sample-app")).toBe("systemctl --user status sample-app");
    expect(houseCommand(["true"])).toEqual(["true"]);
    expect(houseCommand(["true"], sandbox)).toEqual(["/usr/local/libexec/embervy-house-run", "sample", "pipe", "--", "true"]);
    expect(houseInteractiveText(["tmux", "-L", "{{TMUX_SOCKET}}", "attach", "-t", "a b", "-r"], sandbox))
      .toBe("/usr/local/libexec/embervy-house-run sample pty -- tmux -L {{TMUX_SOCKET}} attach -t 'a b' -r");
    expect(shellQuote("a'b")).toBe("'a'\\''b'");
    expect(houseInteractiveText(["echo", "a'b"], ROOT_OWNER)).toBe("'echo' 'a'\\''b'");
  } finally { useHouseOwner(original); }
});

test("invalid owners leave the single live binding unchanged", () => {
  const original = HOUSE_OWNER;
  try {
    useHouseOwner(sandbox);
    const retained = HOUSE_OWNER;
    for (const owner of [{ ...sandbox, user: "bad;name" }, { ...sandbox, home: "relative" },
      { ...sandbox, uid: 0 }, { ...sandbox, uid: -1 }, { ...sandbox, uid: undefined }, { ...sandbox, user: "root" }]) {
      expect(() => useHouseOwner(owner as any)).toThrow("Invalid house owner.");
      expect(HOUSE_OWNER).toBe(retained);
    }
  } finally { useHouseOwner(original); }
});

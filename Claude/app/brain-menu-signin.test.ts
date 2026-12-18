import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

class MenuNode {
  children: MenuNode[] = [];
  textContent = "";
  classList = { toggle() {} };
  addEventListener() {}
  append(...nodes: MenuNode[]) { this.children.push(...nodes); }
  replaceChildren() { this.children = []; }
  texts(): string[] { return [this.textContent, ...this.children.flatMap(node => node.texts())]; }
}

// Run the actual menu renderer and sign-in sections with translation keys as labels.
const source = readFileSync(join(import.meta.dir, "public/app.js"), "utf8");
const start = source.indexOf("  // The Brain menu:");
const end = source.indexOf("  const modelToggle", start);
const render = new Function("document", "t", "heads", `
  ${source.slice(start, end)}
  brainMenuData = { heads, current: {} };
  renderBrainMenu();
`);

function menu(heads: object[]) {
  const body = new MenuNode();
  render({
    getElementById: (id: string) => id === "brain-menu-body" ? body : null,
    createElement: () => new MenuNode(),
    addEventListener() {},
  }, (key: string) => key, heads);
  return body.texts();
}

test("device sign-in comes first and the redirect link remains available", () => {
  const labels = menu([{ name: "gpt", available: false, current: false, families: [] }]);
  const strings = JSON.parse(readFileSync(join(import.meta.dir, "strings/en.json"), "utf8"));
  expect(strings["brainMenu.gptSignIn.device"]).toBe("Sign in with code");
  expect(strings["brainMenu.gptSignIn.security"]).toContain("Device code authorization");
  expect(strings["brainMenu.gptSignIn.start"]).toContain("redirect link");
  expect(labels).toContain("brainMenu.gptSignIn.security");
  expect(labels).toContain("brainMenu.gptSignIn.device");
  expect(labels.indexOf("brainMenu.gptSignIn.start")).toBeGreaterThan(labels.indexOf("brainMenu.gptSignIn.device"));
});

const kinds = ["claude", "gpt", "agy"];
for (const kind of kinds) {
  test(`${kind}: a catalog authentication failure offers sign-in even on the current head`, () => {
    for (const current of [false, true]) {
      const heads = kinds.map(name => ({ name, available: true, families: [], current: current && name === kind,
        catalog: name === kind ? { lastFailure: { kind: "auth", status: 401 } } : undefined }));
      const labels = menu(heads);
      expect(labels.filter(label => label.endsWith("SignIn.title"))).toEqual([`brainMenu.${kind}SignIn.title`]);
      expect(labels).toContain(`brainMenu.${kind}SignIn.start`);
    }
  });

  test(`${kind}: an available head stays signed in without an authentication failure`, () => {
    for (const catalog of [undefined, { lastFailure: null }, { lastFailure: { kind: "network" } }]) {
      const labels = menu([{ name: kind, available: true, current: false, families: [], catalog }]);
      expect(labels).toContain("brainMenu.session");
      expect(labels).not.toContain(`brainMenu.${kind}SignIn.title`);
    }
  });
}

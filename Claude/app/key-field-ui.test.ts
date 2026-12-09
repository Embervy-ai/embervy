import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { houseFeatureDefaults } from "./feature-defaults";
const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
const source = read("public/app.js"), html = read("public/index.html");
const strings = JSON.parse(read("strings/en.json"));
const section = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

// A small tree DOM for the real renderers, chip traversal and dialog lifecycle.
// It models the markup used here, not browser layout, native focus or HTML recovery.
export function messageDOM(fetcher: Function = async () => Response.json({ ok: true, value: "stored value" })) {
  const encode = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  const decode = (s: string) => s.replace(/&(?:amp|lt|gt|quot|#39);/g, entity => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" })[entity]!);
  class Element {
    children: Element[] = []; parent: Element | null = null; attrs: Record<string, string> = {};
    dataset: Record<string, string> = {}; listeners: Record<string, Function> = {}; hidden = false;
    private text = "";
    constructor(public tag: string) {}
    get className() { return this.attrs.class || ""; } set className(value: string) { this.attrs.class = value; }
    get id() { return this.attrs.id || ""; } set id(value: string) { this.attrs.id = value; }
    get parentElement() { return this.parent; }
    get isConnected(): boolean { return this === root || !!this.parent?.isConnected; }
    get textContent(): string { return this.tag === "#text" ? this.text : this.children.map(n => n.textContent).join(""); }
    set textContent(value: string) { if (this.tag === "#text") this.text = value; else this.replaceChildren(textNode(value)); }
    get innerHTML(): string { return this.children.map(n => n.outerHTML).join(""); }
    set innerHTML(value: string) {
      this.replaceChildren(); const stack: Element[] = [this];
      for (const token of value.match(/<[^>]*>|[^<]+/g) || []) {
        if (token.startsWith("</")) { if (stack.length > 1) stack.pop(); continue; }
        if (token.startsWith("<")) {
          const tag = /^<([\w-]+)/.exec(token)?.[1]; if (!tag) throw new Error(`Unsupported markup: ${token}`);
          const node = new Element(tag);
          for (const attr of token.matchAll(/([\w-]+)="([^"]*)"/g)) node.setAttribute(attr[1], decode(attr[2]));
          stack.at(-1)!.append(node);
          if (!token.endsWith("/>") && !["br", "img", "input", "hr", "source"].includes(tag)) stack.push(node);
        } else stack.at(-1)!.append(textNode(decode(token)));
      }
    }
    get outerHTML(): string {
      if (this.tag === "#text") return encode(this.text);
      const attrs = { ...this.attrs, ...Object.fromEntries(Object.entries(this.dataset).map(([k, v]) => [`data-${k.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)}`, v])) };
      return `<${this.tag}${Object.entries(attrs).map(([k, v]) => ` ${k}="${encode(v)}"`).join("")}>${this.innerHTML}</${this.tag}>`;
    }
    setAttribute(name: string, value: string) { this.attrs[name] = value; if (name.startsWith("data-")) this.dataset[name.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value; }
    append(...nodes: Element[]) { for (const n of nodes) { if (n.tag === "#fragment") this.append(...n.children.slice()); else { n.remove(); n.parent = this; this.children.push(n); } } }
    appendChild(n: Element) { this.append(n); return n; }
    replaceChildren(...nodes: Element[]) { for (const n of this.children) n.parent = null; this.children = []; this.append(...nodes); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(n => n !== this); this.parent = null; }
    replaceWith(fragment: Element) {
      const parent = this.parent!; const index = parent.children.indexOf(this); this.remove();
      const nodes = fragment.tag === "#fragment" ? fragment.children.slice() : [fragment];
      for (const n of nodes) { n.remove(); n.parent = parent; }
      parent.children.splice(index, 0, ...nodes);
    }
    matches(selector: string): boolean {
      if (selector.includes(",")) return selector.split(",").some(part => this.matches(part.trim()));
      const descendant = selector.indexOf(" ");
      if (descendant >= 0) return this.matches(selector.slice(descendant + 1)) && !!this.parent?.closest(selector.slice(0, descendant));
      const attribute = selector.indexOf("[");
      if (attribute > 0) return this.matches(selector.slice(0, attribute)) && this.matches(selector.slice(attribute));
      if (selector.startsWith(".")) return this.className.split(" ").includes(selector.slice(1));
      if (selector.startsWith("#")) return this.id === selector.slice(1);
      if (selector.startsWith("[data-")) return selector.slice(6, -1).replace(/-([a-z])/g, (_, c) => c.toUpperCase()) in this.dataset;
      return this.tag === selector;
    }
    querySelectorAll(selector: string): Element[] { return this.children.flatMap(n => [...(n.matches(selector) ? [n] : []), ...n.querySelectorAll(selector)]); }
    querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
    closest(selector: string): Element | null { return this.matches(selector) ? this : this.parent?.closest(selector) || null; }
    addEventListener(name: string, fn: Function) {
      const previous = this.listeners[name];
      this.listeners[name] = (event: any) => Promise.all([previous?.(event), fn(event)]);
    }
    showModal() {} focus() {}
  }
  const textNode = (text: string) => { const node = new Element("#text"); node.textContent = text; return node; };
  const root = new Element("body"), messages = new Element("main"); root.append(messages);
  const document = {
    body: root, getElementById: (id: string) => root.querySelector(`#${id}`),
    createElement: (tag: string) => new Element(tag), createTextNode: textNode, createDocumentFragment: () => new Element("#fragment"),
    createTreeWalker(node: Element) {
      const collect = (n: Element): Element[] => n.children.flatMap(child => child.tag === "#text" ? [child] : collect(child));
      const texts = collect(node); let index = 0;
      return { currentNode: null as Element | null, nextNode() { this.currentNode = texts[index++] || null; return !!this.currentNode; } };
    },
  };
  const refreshes: string[] = [];
  const api = new Function("document", "messagesEl", "NodeFilter", "fetch", "t", "refreshes", `
    const window = {}, location = { origin: 'https://house.test' }, messageIds = new Set(), approvalStates = new Map();
    let lastSeenTs = '', workingEl = null;
    const showTyping = () => {}, atBottom = () => true, scrollToBottom = () => {}, addKeptActions = () => {}, formatTime = () => '';
    const updateApproval = () => {}, refreshApproval = id => refreshes.push(id), refreshMailApproval = id => refreshes.push(id);
    const mailApprovalBusy = new Set(), mailApprovalVersions = new Map(), updateMailApproval = () => {};
    const mailApprovalCards = id => messagesEl.querySelectorAll('[data-email]').filter(card => card.dataset.email === id);
    const copyPlainText = async () => true;
    ${section('  function escapeHtml(', '  function appearanceTextColors(')}
    ${section('  function renderMarkdown(', '  const approvalStates =')}
    ${section('  function renderApprovalCard(', '  const mailApprovalVersions')}
    ${section('  function createMessageBubble(', '  function addVoiceMessage(')}
    ${section('  function keyFieldChips(', '  let lastSentText =')}
    ${section('  messagesEl.addEventListener("click", async (event) => {\n    const button = event.target.closest(".approval-card button[data-mail-action]");', '  // Shared visual shell only.')}
    return { addMessage, keyFieldChips, showKeyField };
  `)(document, messages, { SHOW_TEXT: 4 }, fetcher, (key: string) => strings[key] || key, refreshes);
  return { ...api, document, root, messages, refreshes };
}

test("an unspecified key field feature is enabled without an explicit server default", () => {
  const defaults = houseFeatureDefaults(join(import.meta.dir, "absent-feature-fixture"));
  expect(Object.hasOwn(defaults, "key_field")).toBe(false);
  const code = section("  function featureEnabled(", "  function terminalPanelEnabled(");
  const enabled = new Function("localStorage", "HOUSE_FEATURES", `${code}; return featureEnabled('key_field');`);
  expect(enabled({ getItem: () => null }, defaults)).toBe(true);
  expect(enabled({ getItem: () => null }, { key_field: false })).toBe(false);
  expect(enabled({ getItem: () => JSON.stringify({ features: { key_field: false } }) }, defaults)).toBe(false);
});

test("composer layout keeps the original message field and has an extensible menu", async () => {
  const buttons: string[] = [], menu: string[] = [];
  await new HTMLRewriter().on("#input-row > button", { element(e) { buttons.push(e.getAttribute("id")!); } })
    .on("#plus-menu button", { element(e) { menu.push(e.getAttribute("id")!); } }).transform(new Response(html)).text();
  expect(buttons).toEqual(["plus-btn", "mic-btn", "send-btn"]);
  expect(menu).toEqual(["image-btn", "key-field-btn"]);
  expect(html.indexOf('id="key-field-row"')).toBeLessThan(html.indexOf('id="input-row"'));
  expect(html).toContain('<textarea id="input" placeholder="Write a message..." rows="1" autocomplete="off" data-i18n-placeholder="chat.input.placeholder"></textarea>');
});
export function composer(enabled = true, showKeyField: Function = () => {}, forgetEditedMessage: Function = () => {}) {
  const events: Record<string, Function> = {}, nodes: Record<string, any> = {};
  const element = (id: string): any => nodes[id] ||= {
    hidden: true, value: "", dataset: {}, style: {}, attrs: {}, classes: new Set(), listeners: {}, children: [],
    classList: { toggle(name: string, value: boolean) { value ? nodes[id].classes.add(name) : nodes[id].classes.delete(name); } },
    setAttribute(name: string, value: string) { this.attrs[name] = value; },
    addEventListener(name: string, callback: Function) { this.listeners[name] = callback; },
    querySelector() { return this.children.find((node: any) => node.dataset.active === "true") || null; },
    contains(target: any) { return target === this; }, focus() {},
  };
  const document = { getElementById: element, addEventListener(name: string, callback: Function) { events[name] = callback; } };
  let observe: any, observer: Function;
  class MutationObserver { constructor(callback: Function) { observer = callback; } observe(node: any, options: any) { observe = { node, options }; } }
  const start = source.indexOf('  const plusBtn ='), end = source.indexOf('  function keyFieldChips');
  const menuMarkup = html.slice(html.indexOf('<div id="plus-menu"'), html.indexOf('</div>', html.indexOf('<div id="plus-menu"')));
  element("plus-menu").children = [...menuMarkup.matchAll(/<button id="([^"]+)"/g)].map(match => element(match[1]));
  element("plus-btn").hidden = false;
  const api = new Function("document", "MutationObserver", "featureEnabled", "forgetEditedMessage", "showKeyField", `${source.slice(start, end)}; return { setKeyFieldOpen, setPlusOpen, markPlus };`)(document, MutationObserver, () => enabled, forgetEditedMessage, showKeyField);
  return { api, nodes, element, events, observed: () => observe, mutate: () => observer!() };
}
test("plus toggles, clears values, delegates new buttons and observes generic active state", () => {
  const h = composer(), { nodes } = h;
  const click = () => nodes["plus-btn"].listeners.click({ stopPropagation() {} });
  click(); expect(nodes["plus-menu"].hidden).toBe(false); expect(nodes["plus-btn"].classes.has("open")).toBe(true);
  h.events.click({ target: { closest() { return null; } } }); expect(nodes["plus-menu"].hidden).toBe(true);
  nodes["key-field-btn"].listeners.click(); nodes["key-field-input"].value = "CANARY-composer";
  expect(nodes["plus-btn"].classes.has("marked")).toBe(true);
  click(); expect(nodes["key-field-row"].hidden).toBe(true); expect(nodes["key-field-input"].value).toBe("");
  const extra = h.element("extension"); extra.dataset.active = "true"; h.mutate();
  expect(nodes["plus-btn"].classes.has("marked")).toBe(false);
  nodes["plus-menu"].children.push(extra); h.mutate();
  expect(nodes["plus-btn"].classes.has("marked")).toBe(true);
  h.api.setPlusOpen(true); nodes["plus-menu"].listeners.click({ target: { closest() { return extra; } } });
  expect(nodes["plus-menu"].hidden).toBe(true);
  expect(h.observed().options).toEqual({ subtree: true, childList: true, attributes: true, attributeFilter: ["data-active", "hidden"] });
});
test("the temporary card uses no-store, plain-text copy, and removes all content on close", async () => {
  const nodes: any[] = [], callbacks: any = {};
  const document = {
    getElementById: () => null,
    createElement(tag: string) { const n: any = { tag, textContent: "", isConnected: true, children: [],
      append(...children: any[]) { this.children.push(...children); },
      addEventListener(name: string, fn: Function) { (this.listeners ||= {})[name] = fn; },
      replaceChildren() { this.children = []; }, remove() { this.isConnected = false; }, showModal() {},
    }; nodes.push(n); return n; }, body: { append() {} },
  };
  const fn = source.slice(source.indexOf("  async function showKeyField("), source.indexOf('  let lastSentText ='));
  const value = "CANARY-card-value";
  const run = new Function("document", "fetch", "t", "copyPlainText", `${fn}; return showKeyField;`)(document,
    async (url: string, options: any) => { expect(url).toBe("/api/key-field/abcdef123456"); expect(options.cache).toBe("no-store"); return Response.json({ ok: true, value }); },
    (key: string) => key, async (text: string) => { callbacks.copied = text; return true; });
  await run("abcdef123456");
  const view = nodes[0], pre = nodes.find(n => n.tag === "pre"), buttons = nodes.filter(n => n.tag === "button");
  expect(pre.textContent).toBe(value); await buttons[1].listeners.click(); expect(callbacks.copied).toBe(value);
  buttons[0].listeners.click(); expect(view.isConnected).toBe(false); expect(view.children).toEqual([]);
});
for (const role of ["user", "assistant"]) test(`key field chips in ${role} messages use only the mark identity`, () => {
  const h = messageDOM();
  h.addMessage(role, "Before [Key field · abcdef123456] after", null, role);
  const chip = h.messages.querySelector(".key-field-chip")!;
  expect(chip.dataset.keyField).toBe("abcdef123456");
  expect(chip.textContent).toBe(strings["keyField.title"]);
  expect(h.messages.textContent).toContain("Before "); expect(h.messages.textContent).toContain(" after");
  expect(h.messages.textContent).not.toContain("abcdef123456");
});

for (const kind of ["approval", "email-approval"]) test(`key field chip preserves ${kind} card controls and identity`, async () => {
  const requests: any[] = [];
  const h = messageDOM(async (url: string, options: any) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return Response.json({ status: "allowed" });
  });
  const mark = "[Key field · abcdef123456]";
  const meta = kind === "approval" ? { source: kind, approval_id: "approval-one", detail: `Review ${mark}` }
    : { source: kind, email_id: "mail-one", email_status: "pending_approval", email_detail: `To: person@example.test\nReview ${mark}` };
  h.addMessage("assistant", `Review ${mark}`, null, kind, null, null, null, { id: "quoted", role: "user", snippet: mark }, meta);
  const card = h.messages.querySelector(".approval-card")!;
  expect(card.querySelector(".key-field-chip")).toBeNull();
  if (kind === "approval") expect(card.querySelector(".approval-title")!.textContent).toContain(mark);
  expect(card.querySelector("pre")!.textContent).toContain(mark);
  const chip = h.messages.querySelector(".key-field-chip")!;
  expect(chip.dataset.keyField).toBe("abcdef123456");
  expect(card.dataset[kind === "approval" ? "approval" : "email"]).toBe(kind === "approval" ? "approval-one" : "mail-one");
  const actions = card.querySelector(".approval-actions")!;
  expect(actions.querySelectorAll("button").map(b => kind === "approval" ? b.dataset.decision : b.dataset.mailAction)).toEqual(kind === "approval" ? ["allow", "deny"] : ["send", "discard"]);
  expect(chip.closest(".approval-actions")).toBeNull();
  expect(card.querySelector(".approval-status")!.textContent).toBe(strings["approval.pending"]);
  expect(h.refreshes).toEqual([kind === "approval" ? "approval-one" : "mail-one"]);
  expect(h.messages.querySelectorAll('.key-field-chip')).toHaveLength(1);
  for (const target of h.messages.querySelectorAll('.key-field-chip')) await h.messages.listeners.click({ target });
  expect(requests).toEqual([]);
  await h.messages.listeners.click({ target: actions.querySelectorAll('button')[0] });
  expect(requests).toEqual([kind === "approval"
    ? { url: '/api/approval/approval-one/decide', body: { decision: 'allow' } }
    : { url: '/api/send-email/approve', body: { id: 'mail-one', action: 'send' } }]);
  expect(actions.querySelectorAll('button').every((button: any) => !button.disabled)).toBe(true);
});

test("feature disabled hides only the lock and still opens old chips through the document listener", async () => {
  let opened: Promise<void> | undefined;
  const h = messageDOM(async () => Response.json({ ok: true, value: "CANARY-old-value" }));
  const c = composer(false, (id: string) => { opened = h.showKeyField(id); });
  expect(c.nodes["key-field-btn"].hidden).toBe(true);
  expect(c.nodes["plus-btn"].hidden).toBe(false);
  c.nodes["plus-btn"].listeners.click({ stopPropagation() {} });
  expect(c.nodes["plus-menu"].hidden).toBe(false);
  h.addMessage("assistant", "[Key field · abcdef123456]", null, "old");
  const chip = h.messages.querySelector(".key-field-chip")!;
  expect(chip).not.toBeNull();
  c.events.click({ target: chip }); await opened;
  const dialog = h.root.querySelector("dialog")!;
  expect(dialog.querySelector("pre")!.textContent).toBe("CANARY-old-value");
  expect(h.messages.innerHTML).not.toContain("CANARY-old-value");
  dialog.querySelector("button")!.listeners.click();
  expect(h.root.querySelector("dialog")).toBeNull(); expect(dialog.innerHTML).toBe("");
  expect(h.root.textContent).not.toContain("CANARY-old-value");
});

for (const outcome of [404, 401, "offline"] as const) test(`key field card ${outcome}: one neutral sentence and empty DOM after closing`, async () => {
  const value = "CANARY-refused-value";
  const h = messageDOM(async () => {
    if (outcome === "offline") throw new TypeError(value);
    return Response.json({ ok: false, value, error: value }, { status: outcome });
  });
  await h.showKeyField("abcdef123456");
  const dialog = h.root.querySelector("dialog")!, pre = dialog.querySelector("pre")!;
  expect(pre.textContent).toBe(strings[outcome === 404 ? "keyField.unavailable" : "keyField.failed"]);
  expect(pre.textContent.match(/[.!?](?:\s|$)/g)).toHaveLength(1);
  expect(dialog.querySelectorAll("button")).toHaveLength(1);
  expect(h.root.innerHTML).not.toContain(value);
  dialog.querySelector("button")!.listeners.click();
  expect(h.root.querySelector("dialog")).toBeNull(); expect(dialog.innerHTML).toBe("");
  expect(h.root.textContent).not.toContain(pre.textContent);
});

for (const close of ["cancel", "backdrop"]) test(`key field card ${close} removes content and ignores a late response`, async () => {
  let resolve!: (response: Response) => void;
  const h = messageDOM(() => new Promise<Response>(done => { resolve = done; }));
  const pending = h.showKeyField("abcdef123456");
  const dialog = h.root.querySelector("dialog")!;
  let prevented = false;
  if (close === "cancel") dialog.listeners.cancel({ preventDefault() { prevented = true; } });
  else dialog.listeners.click({ target: dialog });
  resolve(Response.json({ ok: true, value: "CANARY-late" })); await pending;
  expect(prevented).toBe(close === "cancel");
  expect(dialog.innerHTML).toBe(""); expect(dialog.isConnected).toBe(false);
  expect(h.root.innerHTML).not.toContain("CANARY-late");
});

test("marks inside code and links remain literal text", () => {
  const h = messageDOM(), mark = "[Key field · abcdef123456]";
  h.addMessage("assistant", `\`\`\`text\n${mark}\n\`\`\`\n\n\`${mark}\`\n\n[${mark}](https://example.test)\n\n${mark}`, null, "contexts");
  expect(h.messages.querySelectorAll(".key-field-chip")).toHaveLength(1);
  for (const selector of ["pre", "code", "a"]) {
    const nodes = h.messages.querySelectorAll(selector);
    expect(nodes.length).toBeGreaterThan(0);
    for (const node of nodes) {
      expect(node.textContent).toContain(mark);
      expect(node.querySelector(".key-field-chip")).toBeNull();
    }
  }
});

test("the card is centered and copy is emphasized; the chip uses the menu lock", async () => {
  const h = messageDOM(); h.addMessage("user", "[Key field · abcdef123456]", null, "lock");
  const icon = h.messages.querySelector(".key-field-chip")!.querySelector("svg")!;
  expect(icon.innerHTML).toContain('d="M8 11V7a4 4 0 0 1 8 0v4"');
  expect(html).toContain('d="M8 11V7a4 4 0 0 1 8 0v4"');
  await h.showKeyField("abcdef123456");
  expect(h.root.querySelector(".key-field-copy")!.textContent).toBe(strings["keyField.copy"]);
  const css = read("public/style.css");
  expect(css).toMatch(/#key-field-view\s*\{[^}]*margin: auto/);
  expect(css).toMatch(/#key-field-view \.key-field-copy\s*\{[^}]*background: var\(--accent\)/);
  expect(css).toMatch(/#mic-btn \+ #send-btn\s*\{[^}]*margin-left: 4px/);
  expect(css).toMatch(/#input-row\s*\{[^}]*gap: 8px/);
});

test("clicking a key-field chip inside a quote does not trigger jumpToMessage", () => {
  const source = readFileSync(join(import.meta.dir, "public/app.js"), "utf8");
  const idx = source.indexOf('messagesEl.addEventListener("click"');
  expect(idx).toBeGreaterThan(-1);
  const block = source.slice(idx, idx + 320);
  expect(block).toContain('closest("[data-key-field]")');
  expect(block.indexOf('closest("[data-key-field]")')).toBeLessThan(block.indexOf('closest(".msg-quote[data-jump]")'));
});

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "public/app.js"), "utf8");
const strings = JSON.parse(readFileSync(join(import.meta.dir, "strings/en.json"), "utf8"));

function section(start: string, end: string) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  expect(a).toBeGreaterThan(-1);
  expect(b).toBeGreaterThan(a);
  return source.slice(a, b);
}

test("picker includes Open in Notes button only when the notes feature is enabled", () => {
  expect(strings["chat.picker.notes"]).toBe("Open in Notes");
  const pickerCode = section("  function showEmojiPicker(", "  window.sendReaction =");
  expect(pickerCode).toContain('featureEnabled("notes")');
  expect(pickerCode).toContain('window.openInNotes(msgId)');
  expect(pickerCode).toContain('t("chat.picker.notes")');

  const runPicker = (notesEnabled: boolean) => {
    const buttons: { label: string; title?: string }[] = [];
    const doc = {
      querySelector: () => null,
      createElement: () => {
        const el: any = {
          className: "", textContent: "", title: "", ariaLabel: "",
          addEventListener() {},
          appendChild(child: any) { buttons.push({ label: child.textContent, title: child.title }); },
          scrollIntoView() {},
        };
        return el;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const msgEl = { querySelector: () => null, appendChild() {} };
    const fn = new Function(
      "document", "EMOJIS", "keptEntries", "featureEnabled", "t", "window", "toggleKept", "setTimeout",
      pickerCode + "\nreturn showEmojiPicker;"
    )(doc, [], [], (k: string) => (k === "notes" ? notesEnabled : true), (k: string) => strings[k] || k, {}, () => {}, () => {});
    fn(msgEl, "m-1", false);
    return buttons;
  };

  expect(runPicker(true).some(b => b.title === "Open in Notes")).toBe(true);
  expect(runPicker(false).some(b => b.title === "Open in Notes")).toBe(false);
});

test("openInNotes appends bubble text safely under embervy-notes-html and opens the overlay", () => {
  const fnCode = section("  window.openInNotes =", "  document.addEventListener(\"touchstart\"");
  expect(fnCode).toContain("embervy-notes-html");
  expect(fnCode).toMatch(/localStorage\.setItem\(\s*["']embervy-notes-html["']/);

  const stored = new Map<string, string>();
  const children: any[] = [];
  const overlay = { hidden: true };
  let focused = false;
  const editor: any = {
    get innerText() { return children.map(c => c.textContent || "").join("\n"); },
    get innerHTML() { return children.map(c => c.tag === "br" ? "<br>" : `<div>${c.textContent}</div>`).join(""); },
    appendChild(node: any) { children.push(node); },
    focus() { focused = true; },
  };
  const bubble = { _rawText: "First message line" };
  const range = { selected: false, collapsed: false, selectNodeContents() { this.selected = true; }, collapse() { this.collapsed = true; } };
  const sel = { ranges: [] as any[], removeAllRanges() { this.ranges = []; }, addRange(r: any) { this.ranges.push(r); } };
  const doc = {
    querySelector: (s: string) => s === '[data-msg-id="m-42"]' ? bubble : null,
    getElementById: (id: string) => id === "notes-overlay" ? overlay : id === "notes-textarea" ? editor : null,
    createElement: (tag: string) => ({ tag, textContent: "" }),
    createRange: () => range,
  };
  const win: any = { getSelection: () => sel };
  new Function("window", "document", "localStorage", "featureEnabled", "messageSnippetFull", fnCode)(
    win, doc, { setItem: (k: string, v: string) => stored.set(k, v) }, () => true, () => ""
  );

  win.openInNotes("m-42");
  expect(overlay.hidden).toBe(false);
  expect(focused).toBe(true);
  expect(stored.get("embervy-notes-html")).toBe("<div>First message line</div>");

  // Second call separates paragraphs with a break element.
  bubble._rawText = "Second note";
  win.openInNotes("m-42");
  expect(stored.get("embervy-notes-html")).toBe("<div>First message line</div><br><div>Second note</div>");
});

test("notes editor pastes plain text with line breaks and triggers autosave input", () => {
  const notesCode = section("  (function setupNotes() {", "  })();") + "\n  })();";
  expect(notesCode).toContain('editor.addEventListener("paste"');
  expect(notesCode).toContain('getData("text/plain")');

  const listeners = new Map<string, (ev: any) => void>();
  const dispatched: string[] = [];
  const inserted: any[] = [];
  const editor: any = {
    innerHTML: "",
    innerText: "",
    addEventListener(type: string, fn: (ev: any) => void) { listeners.set(type, fn); },
    dispatchEvent(ev: any) { dispatched.push(ev.type); },
    focus() {},
  };
  const stubEl = () => ({ addEventListener() {}, classList: { add() {}, remove() {} }, hidden: true, value: "" });
  const doc = {
    getElementById: (id: string) => id === "notes-textarea" ? editor : stubEl(),
    querySelectorAll: () => [],
    createDocumentFragment: () => {
      const items: any[] = [];
      return {
        items,
        appendChild(n: any) { items.push(n); },
        get lastChild() { return items[items.length - 1]; },
      };
    },
    createTextNode: (t: string) => ({ type: "text", text: t }),
    createElement: (tag: string) => ({ type: "el", tag }),
    queryCommandState: () => false,
    execCommand() {},
  };
  const range = { insertNode(frag: any) { inserted.push(...frag.items); }, setStartAfter() {}, collapse() {} };
  const sel = { rangeCount: 1, deleteFromDocument() {}, getRangeAt: () => range, removeAllRanges() {}, addRange() {} };
  const win: any = { getSelection: () => sel };

  new Function("window", "document", "localStorage", "Event", "t", "clearTimeout", "setTimeout", notesCode)(
    win, doc, { getItem: () => "", setItem() {} },
    class FakeEvent { constructor(public type: string) {} },
    (k: string) => k, () => {}, () => {}
  );

  let prevented = false;
  listeners.get("paste")!({
    clipboardData: { getData: (mime: string) => mime === "text/plain" ? "line one\nline two" : '<span style="color:#fff">styled</span>' },
    preventDefault() { prevented = true; },
  });
  expect(prevented).toBe(true);
  expect(inserted).toEqual([{ type: "text", text: "line one" }, { type: "el", tag: "br" }, { type: "text", text: "line two" }]);
  expect(dispatched).toContain("input");
});

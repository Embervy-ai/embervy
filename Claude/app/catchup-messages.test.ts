import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const source = readFileSync(join(import.meta.dir, "public/app.js"), "utf8");

function sliceBetween(startMarker: string, endMarker: string): string {
  const start = source.indexOf(startMarker);
  if (start < 0) throw new Error(`Missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  if (end < 0) throw new Error(`Missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

interface FakeNode {
  className: string;
  innerHTML: string;
  style: Record<string, string>;
  dataset: Record<string, string>;
  attrs: Record<string, string>;
  parentNode: any;
  offsetTop: number;
  height: number;
  setAttribute(name: string, val: string): void;
  getAttribute(name: string): string | null;
  addEventListener(): void;
  querySelector(sel: string): any;
  querySelectorAll(): any[];
  before(node: FakeNode): void;
  remove(): void;
  closest(sel: string): any;
}

function makeHarness(opts: { initialScrollTop?: number; clientHeight?: number; atBottom?: boolean; nativeScrollAnchoring?: boolean } = {}) {
  const children: FakeNode[] = [];
  let reactionLoadCount = 0;
  let scrollBottomCalls: boolean[] = [];
  let markNewCalls = 0;
  let serverResponses: Array<any[]> = [];
  let fetchCount = 0;
  let hangNext = 0;
  const nativeAnchoring = Boolean(opts.nativeScrollAnchoring);

  function recomputeLayout(insertedAboveScroll = false, deltaH = 0) {
    let top = 0;
    for (const child of children) {
      child.offsetTop = top;
      top += child.height;
    }
    messagesEl.scrollHeight = top;
    if (nativeAnchoring && insertedAboveScroll && deltaH > 0) {
      messagesEl.scrollTop += deltaH;
    }
  }

  const messagesEl: any = {
    children,
    scrollTop: opts.initialScrollTop ?? 0,
    clientHeight: opts.clientHeight ?? 400,
    scrollHeight: 0,
    getBoundingClientRect: () => ({ top: 60, bottom: 60 + messagesEl.clientHeight }),
    scrollTo(arg: { top: number; behavior?: string }) {
      messagesEl.scrollTop = arg.top;
    },
    appendChild(node: FakeNode) {
      node.parentNode = messagesEl;
      children.push(node);
      recomputeLayout(false, 0);
      return node;
    },
    insertBefore(node: FakeNode, ref: FakeNode | null) {
      node.parentNode = messagesEl;
      const idx = ref ? children.indexOf(ref) : -1;
      const above = Boolean(ref && ref.offsetTop <= messagesEl.scrollTop);
      if (idx >= 0) children.splice(idx, 0, node);
      else children.push(node);
      recomputeLayout(above, node.height);
      return node;
    },
    querySelectorAll(sel: string) {
      if (sel === ".message[data-msg-id]") return children.filter((c) => "data-msg-id" in c.attrs);
      if (sel === "[data-house-history]") return [];
      if (sel === ".message[data-message-ts]") return children.filter((c) => c.dataset.messageTs);
      return [];
    },
  };

  function makeNode(): FakeNode {
    const node: FakeNode = {
      className: "",
      innerHTML: "",
      style: {},
      dataset: {},
      attrs: {},
      parentNode: null,
      offsetTop: 0,
      height: 100,
      setAttribute(name: string, val: string) { this.attrs[name] = val; },
      getAttribute(name: string) { return this.attrs[name] ?? null; },
      addEventListener() {},
      querySelector(sel: string) {
        if (sel === ".voice-play-btn") return { onclick: null };
        return null;
      },
      querySelectorAll() { return []; },
      before(other: FakeNode) { messagesEl.insertBefore(other, node); },
      remove() {
        const idx = children.indexOf(node);
        if (idx >= 0) children.splice(idx, 1);
        node.parentNode = null;
        recomputeLayout(false, 0);
      },
      closest() { return node; },
    };
    (node as any).getBoundingClientRect = () => ({
      top: 60 + node.offsetTop - messagesEl.scrollTop,
      bottom: 60 + node.offsetTop + node.height - messagesEl.scrollTop,
    });
    Object.defineProperty(node, "nextSibling", { get: () => children[children.indexOf(node) + 1] ?? null });
    return node;
  }

  const document = { createElement: () => makeNode() };
  let isAtBottom = opts.atBottom ?? true;

  const fetchImpl = async (_url: string, init?: { signal?: AbortSignal }) => {
    fetchCount++;
    if (hangNext > 0) {
      hangNext--;
      return await new Promise<never>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    }
    const next = serverResponses.length > 1 ? serverResponses.shift()! : (serverResponses[0] ?? []);
    return { ok: true, json: async () => next };
  };

  const pure = sliceBetween("  function escapeHtml(text) {", "  function appearanceTextColors(background) {");
  const markdown = sliceBetween("  function renderMarkdown(text) {", "  const approvalStates = new Map();");
  const bubbleAndAdd = sliceBetween("  function createMessageBubble(", "  function formatDuration(");
  const catchUpBlock = sliceBetween("  function serverMessageDedupKey(", "  async function loadStoredReactions()").replace("CATCH_UP_TIMEOUT_MS = 120_000", "CATCH_UP_TIMEOUT_MS = 40");

  const api = new Function("env", `
    const {
      document, messagesEl, fetch, getAtBottom, onScrollBottom, onMarkNew, onLoadReactions,
    } = env;
    const t = (key) => key;
    const location = { origin: "https://app.example" };
    const window = {};
    const messageIds = new Set();
    const approvalStates = new Map();
    let lastSeenTs = null;
    const workingEl = null;
    const showTyping = () => {};
    const keyFieldChips = () => {};
    const addKeptActions = () => {};
    const formatTime = (ts) => String(ts).slice(11, 16);
    const formatDuration = (sec) => String(sec || 0);
    const handleVoicePlay = () => {};
    const showEmojiPicker = () => {};
    const updateApproval = () => {};
    const refreshApproval = () => {};
    const refreshMailApproval = () => {};
    const refreshOpenApprovals = () => {};
    const atBottom = () => getAtBottom();
    const scrollToBottom = (force = false) => onScrollBottom(force);
    const markNewMessage = () => onMarkNew();
    const loadStoredReactions = async () => onLoadReactions();
    ${pure}
    ${markdown}
    ${bubbleAndAdd}
    ${catchUpBlock}
    return {
      addMessage,
      catchUpMessages,
      mergeServerMessages,
      getLastSeenTs: () => lastSeenTs,
      getMessageIds: () => new Set(messageIds),
    };
  `)({
    document,
    messagesEl,
    fetch: fetchImpl,
    getAtBottom: () => isAtBottom,
    onScrollBottom: (force: boolean) => scrollBottomCalls.push(force),
    onMarkNew: () => { markNewCalls++; },
    onLoadReactions: () => { reactionLoadCount++; },
  });

  return {
    api,
    messagesEl,
    children,
    setAtBottom(val: boolean) { isAtBottom = val; },
    setServerResponses(...responses: Array<any[]>) { serverResponses = responses; },
    getIds: () => children.map((c) => c.getAttribute("data-msg-id")),
    getReactionLoadCount: () => reactionLoadCount,
    getScrollBottomCalls: () => scrollBottomCalls,
    getMarkNewCalls: () => markNewCalls,
    hangNextFetch() { hangNext = 1; },
    getFetchCount: () => fetchCount,
    resetCounters() {
      scrollBottomCalls = [];
      markNewCalls = 0;
      reactionLoadCount = 0;
      fetchCount = 0;
    },
  };
}

describe("PWA catchUpMessages reconnect recovery", () => {
  test("empty chat (lastSeenTs === null) fetches and renders first missed message", async () => {
    const h = makeHarness();
    expect(h.api.getLastSeenTs()).toBeNull();
    h.setServerResponses([
      { id: "msg-1", role: "assistant", text: "First message while offline", ts: "2026-12-21T10:00:00.000Z" },
    ]);

    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["msg-1"]);
    expect(h.children[0].innerHTML).toContain("First message while offline");
    expect(h.getReactionLoadCount()).toBe(1);
    expect(h.getScrollBottomCalls()).toEqual([true]);
  });

  test("live WebSocket message C arriving before catch-up does not lose missed message B and inserts B chronologically", async () => {
    const h = makeHarness();
    // Message A was already visible before disconnect.
    h.api.addMessage("user", "Message A", "2026-12-21T10:00:00.000Z", "id-A");
    // Message C arrives over reconnected WebSocket before catch-up completes.
    const nodeC = h.api.addMessage("assistant", "Message C", "2026-12-21T10:02:00.000Z", "id-C");
    // Mark nodeC with a custom property to prove existing DOM nodes & reactions are preserved intact.
    (nodeC as any).existingReactionMarker = "heart-preserved";
    expect(h.getIds()).toEqual(["id-A", "id-C"]);
    expect(h.api.getLastSeenTs()).toBe("2026-12-21T10:02:00.000Z");

    h.setServerResponses([
      { id: "id-A", role: "user", text: "Message A", ts: "2026-12-21T10:00:00.000Z" },
      {
        id: "id-B", role: "assistant", text: "Missed B", ts: "2026-12-21T10:01:00.000Z",
        reply_to: { id: "id-A", role: "user", snippet: "Message A" },
      },
      { id: "id-C", role: "assistant", text: "Message C", ts: "2026-12-21T10:02:00.000Z" },
    ]);

    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A", "id-B", "id-C"]);
    expect(h.children[1].innerHTML).toContain("Missed B");
    expect(h.children[1].innerHTML).toContain("Message A"); // reply_to quote preserved
    expect((h.children[2] as any).existingReactionMarker).toBe("heart-preserved");
  });

  test("two distinct IDs with identical timestamps both appear in exact server order", async () => {
    const sameTs = "2026-12-21T10:05:00.000Z";
    // Case 1: first arrived live, second missed
    const h1 = makeHarness();
    h1.api.addMessage("assistant", "Part 1", sameTs, "id-1");
    h1.setServerResponses([
      { id: "id-1", role: "assistant", text: "Part 1", ts: sameTs },
      { id: "id-2", role: "assistant", text: "Part 2", ts: sameTs },
    ]);
    await h1.api.catchUpMessages();
    expect(h1.getIds()).toEqual(["id-1", "id-2"]);

    // Case 2: second arrived via WS first, first missed
    const h2 = makeHarness();
    h2.api.addMessage("assistant", "Part 2", sameTs, "id-2");
    h2.setServerResponses([
      { id: "id-1", role: "assistant", text: "Part 1", ts: sameTs },
      { id: "id-2", role: "assistant", text: "Part 2", ts: sameTs },
    ]);
    await h2.api.catchUpMessages();
    expect(h2.getIds()).toEqual(["id-1", "id-2"]);
  });

  test("voice message missed before a live text message is inserted chronologically", async () => {
    const h = makeHarness();
    h.api.addMessage("user", "A", "2026-12-21T10:00:00.000Z", "id-A");
    h.api.addMessage("assistant", "C", "2026-12-21T10:02:00.000Z", "id-C");
    h.setServerResponses([
      { id: "id-A", role: "user", text: "A", ts: "2026-12-21T10:00:00.000Z" },
      { id: "id-V", role: "assistant", text: "Voice transcript", ts: "2026-12-21T10:01:00.000Z", audio_url: "/api/images/v.mp3", duration: 12 },
      { id: "id-C", role: "assistant", text: "C", ts: "2026-12-21T10:02:00.000Z" },
    ]);
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A", "id-V", "id-C"]);
    expect(h.children[1].className).toContain("voice-message");
  });

  test("repeated and overlapping catch-up calls produce zero duplicates and do not spuriously mark new messages", async () => {
    const h = makeHarness({ atBottom: false, initialScrollTop: 150 });
    const history = [
      { id: "id-1", role: "user", text: "One", ts: "2026-12-21T10:00:00.000Z" },
      { id: "id-2", role: "assistant", text: "Two", ts: "2026-12-21T10:01:00.000Z" },
    ];
    h.setServerResponses(history);
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-1", "id-2"]);

    h.resetCounters();
    await Promise.all([h.api.catchUpMessages(), h.api.catchUpMessages()]);
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-1", "id-2"]);
    expect(h.getScrollBottomCalls()).toEqual([]);
    expect(h.getMarkNewCalls()).toBe(0);
  });

  test("preserves scroll position when user is reading higher up and compensates for insertions above viewport", async () => {
    const h = makeHarness({ atBottom: false, initialScrollTop: 150 });
    h.api.addMessage("user", "A", "2026-12-21T10:00:00.000Z", "id-A"); // offsetTop 0..100
    h.api.addMessage("assistant", "C", "2026-12-21T10:02:00.000Z", "id-C"); // offsetTop 100..200
    h.api.addMessage("user", "D", "2026-12-21T10:03:00.000Z", "id-D"); // offsetTop 200..300
    h.messagesEl.scrollTop = 150;
    h.resetCounters();

    // Missed B belongs before C (offsetTop 100 <= scrollTop 150 -> inserted above viewport)
    // and E belongs at the bottom (below viewport).
    h.setServerResponses([
      { id: "id-A", role: "user", text: "A", ts: "2026-12-21T10:00:00.000Z" },
      { id: "id-B", role: "assistant", text: "Missed B", ts: "2026-12-21T10:01:00.000Z" },
      { id: "id-C", role: "assistant", text: "C", ts: "2026-12-21T10:02:00.000Z" },
      { id: "id-D", role: "user", text: "D", ts: "2026-12-21T10:03:00.000Z" },
      { id: "id-E", role: "user", text: "From other device", ts: "2026-12-21T10:04:00.000Z" },
    ]);

    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A", "id-B", "id-C", "id-D", "id-E"]);
    // Must not force scroll to bottom while reading above; scrollTop shifts only by B's height (+100), not E's.
    expect(h.getScrollBottomCalls()).toEqual([]);
    expect(h.messagesEl.scrollTop).toBe(250);
    expect(h.getMarkNewCalls()).toBe(1);
  });

  test("fallback timestamp ordering places missed message before a brand-new WS message not yet in /api/messages", async () => {
    const h = makeHarness();
    h.api.addMessage("user", "A", "2026-12-21T10:00:00.000Z", "id-A");
    // D arrived via WS after the server already serialized [A, B].
    h.api.addMessage("assistant", "Live D", "2026-12-21T10:05:00.000Z", "id-D");
    h.setServerResponses([
      { id: "id-A", role: "user", text: "A", ts: "2026-12-21T10:00:00.000Z" },
      { id: "id-B", role: "assistant", text: "Missed B", ts: "2026-12-21T10:01:00.000Z" },
    ]);

    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A", "id-B", "id-D"]);
  });

  test("id-less live WebSocket broadcast is not duplicated by catch-up", async () => {
    const h = makeHarness();
    const ts = "2026-12-21T10:10:00.000Z";
    h.api.addMessage("assistant", "Runtime restarted", ts, undefined);
    expect(h.children).toHaveLength(1);
    h.setServerResponses([
      { role: "assistant", text: "Runtime restarted", ts },
    ]);
    await h.api.catchUpMessages();
    expect(h.children).toHaveLength(1);
  });

  test("does not double-jump scrollTop in browsers with native scroll anchoring (Chromium)", async () => {
    const h = makeHarness({ atBottom: false, initialScrollTop: 150, nativeScrollAnchoring: true });
    h.api.addMessage("user", "A", "2026-12-21T10:00:00.000Z", "id-A");
    h.api.addMessage("assistant", "C", "2026-12-21T10:02:00.000Z", "id-C");
    h.api.addMessage("user", "D", "2026-12-21T10:03:00.000Z", "id-D");
    h.messagesEl.scrollTop = 150;
    h.resetCounters();

    h.setServerResponses([
      { id: "id-A", role: "user", text: "A", ts: "2026-12-21T10:00:00.000Z" },
      { id: "id-B", role: "assistant", text: "Missed B", ts: "2026-12-21T10:01:00.000Z" },
      { id: "id-C", role: "assistant", text: "C", ts: "2026-12-21T10:02:00.000Z" },
      { id: "id-D", role: "user", text: "D", ts: "2026-12-21T10:03:00.000Z" },
    ]);
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A", "id-B", "id-C", "id-D"]);
    // Native anchoring already moved scrollTop 150 -> 250; anchor delta is 0 so no second +100 jump!
    expect(h.messagesEl.scrollTop).toBe(250);
  });

  test("a request that never settles gives way to the next catch-up", async () => {
    const h = makeHarness();
    h.setServerResponses([{ id: "id-A", role: "user", text: "A", ts: "2026-12-21T10:00:00.000Z" }]);
    h.hangNextFetch();
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual([]);
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A"]);
    expect(h.getFetchCount()).toBe(2);
  });

  test("a device clock that runs ahead does not put the answer above its question", async () => {
    const h = makeHarness();
    h.api.addMessage("assistant", "A1", "2026-12-21T10:00:00.000Z", "id-A1");
    h.api.addMessage("user", "U", "2026-12-21T10:06:00.000Z", "id-U"); // the device is five minutes ahead
    h.setServerResponses([
      { id: "id-A1", role: "assistant", text: "A1", ts: "2026-12-21T10:00:00.000Z" },
      { id: "id-U", role: "user", text: "U", ts: "2026-12-21T10:01:00.000Z" },
      { id: "id-A2", role: "assistant", text: "A2", ts: "2026-12-21T10:02:00.000Z" },
      { id: "id-A3", role: "assistant", text: "A3", ts: "2026-12-21T10:03:00.000Z" },
    ]);
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A1", "id-U", "id-A2", "id-A3"]);
  });

  test("a bubble only this device knows keeps its place by time", async () => {
    const h = makeHarness();
    h.api.addMessage("assistant", "A1", "2026-12-21T10:00:00.000Z", "id-A1");
    h.api.addMessage("user", "not uploaded", "2026-12-21T10:05:00.000Z", "local-1");
    h.setServerResponses([
      { id: "id-A1", role: "assistant", text: "A1", ts: "2026-12-21T10:00:00.000Z" },
      { id: "id-X", role: "assistant", text: "X", ts: "2026-12-21T10:10:00.000Z" },
    ]);
    await h.api.catchUpMessages();
    expect(h.getIds()).toEqual(["id-A1", "local-1", "id-X"]);
  });
});

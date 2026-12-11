import { expect, test } from "bun:test";
import { safeConversation, undoLastCompletedTurn } from "./flag-hold";
import { adaptConversationLog, orderedRecords } from "./wake-bridge";
import { currentVisibleMessages, extractBridge, historyFromConversationLog, historyToMarkdown, isAppCommand, makeInitialState, projectForHead } from "./brain";

function turns() {
  return ["FIRST_TURN_CANARY", "SECOND_TURN_CANARY"].flatMap((text, i) => {
    const common = { flag_turn: `turn-${i}`, flag_at: `2026-11-20T10:0${i}:00.000Z` };
    return [
      { ...common, role: "user", content: text },
      { ...common, role: "assistant", content: null, tool_calls: [{ id: `tool-${i}`, function: { name: "Read", arguments: JSON.stringify({ path: text }) } }] },
      { ...common, role: "tool", content: text, tool_call_id: `tool-${i}` },
      { ...common, role: "assistant", content: `Answer ${text}`, flag_complete: true },
    ];
  });
}

test("undo is an app command and takes two whole completed turns, not individual messages", () => {
  expect(isAppCommand("/undo")).toBe(true);
  const history = turns();
  const rawBefore = JSON.stringify(history);
  const state = makeInitialState([]);
  state.history = history as any;
  state.inletBlocks = { 4: "SECOND_INLET_CANARY" };
  expect(undoLastCompletedTurn(history)).toEqual({ id: "turn-1", at: "2026-11-20T10:01:00.000Z" });
  for (const surface of [JSON.stringify(safeConversation(history)), JSON.stringify(currentVisibleMessages(state, null, true)),
    JSON.stringify(projectForHead(history, "fixture", false)), extractBridge(history as any)]) {
    expect(surface).toContain("FIRST_TURN_CANARY");
    expect(surface).not.toContain("SECOND_TURN_CANARY");
    expect(surface).not.toContain("SECOND_INLET_CANARY");
  }
  expect(historyToMarkdown(history as any, { name: "Fixture", date: "2026-11-20" })).toContain("SECOND_TURN_CANARY");
  expect(undoLastCompletedTurn(history)).toEqual({ id: "turn-0", at: "2026-11-20T10:00:00.000Z" });
  expect(safeConversation(history)).toEqual([]);
  expect(undoLastCompletedTurn(history)).toBeNull();
  expect(history).toHaveLength(8);
  expect(rawBefore).toContain("FIRST_TURN_CANARY");
  expect(rawBefore).toContain("SECOND_TURN_CANARY");
});

test("persisted undo tombstones affect the next bridge, but not chronicle catch-up", () => {
  const records = turns();
  const log = [...records, { role: "system", flag_action: "undo", flag_turn: "turn-1" }].map(r => JSON.stringify(r)).join("\n");
  expect(JSON.stringify(orderedRecords(log))).not.toContain("SECOND_TURN_CANARY");
  expect(adaptConversationLog(log)).not.toContain("SECOND_TURN_CANARY");
  expect(historyToMarkdown(historyFromConversationLog(log), { name: "Fixture", date: "2026-11-20" })).toContain("SECOND_TURN_CANARY");
  expect(log).toContain("SECOND_TURN_CANARY");
});

test("incomplete and held turns are not undo targets", () => {
  expect(undoLastCompletedTurn([])).toBeNull();
  expect(undoLastCompletedTurn([{ role: "user", flag_turn: "incomplete" }])).toBeNull();
  expect(undoLastCompletedTurn([{ role: "assistant", flag_turn: "held", flag_complete: true, flag_held: true }])).toBeNull();
});

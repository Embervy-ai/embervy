import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countRealTurns, extractBridge, historyFromConversationLog, historyToMarkdown } from "./brain";
import { NoteMarks, noteLabel } from "./note-marks";

const wrote = (id: number, kind = "observation") => `Wrote event ${id} (kind=${kind}, weight=medium, embedded=1)\n\n{"event_id":${id}}`;
const call = (id: string, args: object, name = "mcp__lore__write") => ({ role: "assistant", content: null, tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const result = (id: string, content: unknown) => ({ role: "tool", tool_call_id: id, content });

const cases: Array<[string, unknown, unknown, unknown]> = [
  ["The first evening", "The first evening: we sat on the floor between boxes.", "Mina", ["home"]],
  ["Moved on 24.10.2026 to the harbour", "Moved on 24.10.2026 to the harbour. It rained.", "", []],
  ["The yellow coat", "30.12.2026, 13:19: The yellow coat (she wore it)", "", []],
  ["The harbour at night", "2026-12-30 13:19 The harbour at night. It rained.", "", []],
  ["Moved boxes", "24.10.: Moved boxes", "", []],
  ["30.12.2026, 13:19", "30.12.2026, 13:19", "", []],
  ["Another house", "30.12.2026, 13:19 (office, Mina): Another house. It is small.", "", []],
  ["Another house", "30.12.2026 (office) Another house", "", []],
  ["Draft of the letter", "28.12.2026, 05 Uhr: Draft of the letter", "", []],
  ["Draft of the letter", "2026-12-28 at 5:30 pm: Draft of the letter", "", []],
  ["Draft of the letter", "2026-12-28, 5 pm Draft of the letter", "", []],
  ["Draft of the letter", "23.12.2026, 11.30 Uhr: Draft of the letter", "", []],
  ["11.30 euros found", "23.12.2026: 11.30 euros found", "", []],
  ["(yard) -5 degrees in the yard", "2026-12-30 13:19 (yard) -5 degrees in the yard", "", []],
  ["5 hours of rain", "2026-12-28: 5 hours of rain", "", []],
  ["12.5 percent more light", "12.5 percent more light", "", []],
  ["She laughed", "She laughed! And then the lights went out.", "", []],
  ["Works in a bakery", "CANON Mina, employer: Works in a bakery (since May).", "Mina", ["canon:employer"]],
  ["Mina: tattoo, biography", "The drawing that later became the tattoo on her shoulder came from a trip she took when she was twenty-one", "Mina", ["tattoo", "biography"]],
  ["The drawing that later became the tattoo on her shoulder came from a …", "The drawing that later became the tattoo on her shoulder came from a trip she took when she was twenty-one", "Mina", []],
  ["a b c", "a [b] c", "", []],
  ["", "", "", []],
  ["", "API_TOKEN=abc123 is the key for the shop", "", []],
  ["", "Password: hunter2", "", ["shop"]],
  ["", "CANON Passwort: hunter2", "", []],
  ["", "OK", "", ["token=demo"]],
  ["", "OK", "", ["token\u00a0=demo"]],
  ["Harbour", "A🌟", "", ["Harbour"]],
  [`${"a".repeat(68)} …`, `${"a".repeat(68)} 🌟 ${"b".repeat(60)}`, "", []],
];

test("a note is named by its own first words", () => {
  for (const [label, content, entity, tags] of cases) expect(noteLabel(content, entity, tags)).toBe(label);
});

test("the archive script for Claude Code houses names notes the same way", () => {
  const dir = mkdtempSync(join(tmpdir(), "note-marks-"));
  try {
    writeFileSync(join(dir, "cases.json"), JSON.stringify(cases));
    const run = Bun.spawnSync(["python3", "-c", "import json,sys; sys.path.insert(0, sys.argv[1]); from note_marks import note_label; print(json.dumps([note_label(c, e, t) for _, c, e, t in json.load(open(sys.argv[2]))]))",
      join(import.meta.dir, "../Claude/scripts"), join(dir, "cases.json")]);
    expect(run.stderr.toString()).toBe("");
    expect(JSON.parse(run.stdout.toString())).toEqual(cases.map(([label]) => label));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the mark stands under what was said last before the note, in both archive styles, and not in the bridge", () => {
  const history: any[] = [
    { role: "user", content: "Do you remember the harbour?" },
    { role: "assistant", content: null, tool_calls: [{ id: "r1", type: "function", function: { name: "mcp__app__reply", arguments: JSON.stringify({ text: "I do. You wore the yellow coat." }) } }] },
    result("r1", "sent"),
    call("w1", { kind: "observation", content: "The yellow coat: she still has it." }),
    result("w1", [{ type: "text", text: wrote(42) }]),
    { role: "user", content: "It hangs in the hall." },
    { role: "assistant", content: "Good. Then we take it along." },
  ];
  for (const style of ["house", "brain"] as const) {
    const md = historyToMarkdown(history, { name: "Session_9", date: "2026-12-31" }, style);
    expect(md.match(/\[obs42 · The yellow coat\]/g)).toHaveLength(1);
    expect(md).toContain("You wore the yellow coat.");
    expect(md.indexOf("[obs42")).toBeGreaterThan(md.indexOf("You wore the yellow coat."));
    expect(md.indexOf("[obs42")).toBeLessThan(md.indexOf("It hangs in the hall."));
  }
  expect(extractBridge(history)).not.toContain("[obs42");
});

test("only a confirmed observation leaves a mark", () => {
  const marks = new NoteMarks();
  const seen = [
    call("j", { kind: "journal", content: "Rain." }), result("j", wrote(1, "journal")),
    call("t", { kind: "todo", content: "Call back" }), result("t", wrote(2, "todo")),
    call("f", { kind: "observation", content: "Lost" }), result("f", "Error: database unavailable"),
    call("o", { kind: "observation", content: "Kept" }, "write"), result("o", wrote(3)), result("o", wrote(3)),
    result("x", wrote(4)),
    { role: "assistant", content: null, tool_calls: [{ id: "b", function: { name: "write", arguments: "{" } }] }, result("b", wrote(5)),
  ].map((record) => marks.next(record as any)).filter(Boolean);
  expect(seen).toEqual(["[obs3 · Kept]", "[obs5]"]);
});

test("a note written before the first word of a session follows that word", () => {
  const history: any[] = [call("w", { kind: "observation", content: "Woke up" }), result("w", wrote(7)), { role: "user", content: "Good morning." }];
  for (const style of ["house", "brain"] as const) {
    const md = historyToMarkdown(history, { name: "Session_1", date: "2026-12-31" }, style);
    expect(md.match(/\[obs7 · Woke up\]/g)).toHaveLength(1);
    expect(md.indexOf("[obs7")).toBeGreaterThan(md.indexOf("Good morning."));
  }
});

test("a turn of a pipe head keeps its marks: the calls are in the log only, the archive reads one message per turn", () => {
  const line = (record: object) => JSON.stringify({ ts: "2026-12-31T10:00:00Z", ...record });
  const reply = { id: "r", type: "function", function: { name: "mcp__app__reply", arguments: JSON.stringify({ text: "You wore the yellow coat." }) } };
  const pipe = [
    line({ role: "user", content: "Do you remember?", human_input: true }),
    line({ origin: "claude_pipe", role: "assistant", content: null, tool_calls: [reply] }),
    line({ origin: "claude_pipe", role: "tool", tool_call_id: "r", content: "sent" }),
    line({ origin: "claude_pipe", ...call("w", { kind: "observation", content: "The yellow coat: she has it." }) }),
    line({ origin: "claude_pipe", ...result("w", [{ type: "text", text: wrote(42) }]) }),
  ];
  // Finished turn: the aggregate message carries the marks.
  const done = [...pipe, line({ via: "pipe", role: "assistant", content: ".", outreach_text: "You wore the yellow coat.", note_marks: ["[obs42 · The yellow coat]", "not a mark\n---"] })].join("\n");
  // Killed before the turn was summed up: the marks come from the calls themselves.
  for (const log of [done, pipe.join("\n")]) for (const style of ["house", "brain"] as const) {
    const md = historyToMarkdown(historyFromConversationLog(log), { name: "Session_2", date: "2026-12-31" }, style);
    expect(md).toContain("You wore the yellow coat.\n\n[obs42 · The yellow coat]\n");
    expect(md.match(/\[obs42/g)).toHaveLength(1);
    expect(md).not.toContain("not a mark");
  }
});

test("arguments the house keeps out of its records leave a bare number, a failed call nothing", () => {
  const marks = new NoteMarks();
  const seen = [
    call("a", { reference: "kept elsewhere" }), result("a", wrote(8)),
    call("b", { kind: "observation", content: "Failed" }), { ...result("b", wrote(9)), is_error: true },
  ].map((record) => marks.next(record as any)).filter(Boolean);
  expect(seen).toEqual(["[obs8]"]);
});

test("a note confirmed before the first reply of a killed turn waits for that reply; block results stay readable", () => {
  const line = (record: object) => JSON.stringify({ ts: "2026-12-31T10:00:00Z", ...record });
  const log = [
    line({ role: "user", content: "Do you remember?", human_input: true }),
    line({ origin: "claude_pipe", ...call("w", { kind: "observation", content: "The yellow coat: she has it." }) }),
    line({ origin: "claude_pipe", ...result("w", [{ type: "text", text: wrote(42) }]) }),
    line({ origin: "claude_pipe", role: "assistant", content: null, tool_calls: [{ id: "r", type: "function", function: { name: "mcp__app__reply", arguments: JSON.stringify({ text: "You wore the yellow coat." }) } }] }),
  ].join("\n");
  expect(historyToMarkdown(historyFromConversationLog(log), { name: "Session_2", date: "2026-12-31" }, "house")).toContain("You wore the yellow coat.\n\n[obs42 · The yellow coat]\n");
  const cut = log.split("\n").slice(0, 3).join("\n");
  for (const style of ["house", "brain"] as const) expect(historyToMarkdown(historyFromConversationLog(cut), { name: "Session_2", date: "2026-12-31" }, style)).toContain("Do you remember?\n\n[obs42 · The yellow coat]\n");
  // A held turn keeps its finished calls in the history itself.
  const held = historyFromConversationLog([
    line({ role: "user", content: "Do you remember?", human_input: true }),
    line({ flag_retained: true, origin: "claude_pipe", ...call("w", { kind: "observation", content: "Kept" }) }),
    line({ flag_retained: true, origin: "claude_pipe", ...result("w", [{ type: "text", text: wrote(43) }]) }),
  ].join("\n"));
  expect(held.at(-1)!.content).toStartWith("Wrote event 43");
  expect(historyToMarkdown(held, { name: "Session_3", date: "2026-12-31" }, "house")).toContain("[obs43 · Kept]");
  expect(countRealTurns(held)).toBe(1);
});

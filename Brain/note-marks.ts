// Marks in the archive where the agent wrote something into Lore: [obs42 · The first evening].
// The archive keeps speech and drops tool calls, and with them the place a note belongs to. The
// number leads from the passage to the note, and a search for "obs42" from the note back to the
// passage. Only observations: journals stay unsearchable, todos disappear once they are done.

// The archive must not carry a secret that so far stood only in a tool call. Better a bare number too often.
const SECRET_LIKE = /(?:token|secret|passwor[dt]|kennwort|api[_ -]?key|private[_ -]?key)\w*["']?\s*[=:]|(?=[\w-]*\d)(?=[\w-]*[a-z])[\w-]{24,}/i;

// A date says nothing when leafing through: the archive dates every passage anyway.
const DATED = /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}\.\s?\d{1,2}\.(?:\s?\d{4}|\d{2})?)(?:[, ]+(?:at |um )?(?:\d{1,2}:\d{2}(?::\d{2})?(?:\s?(?:Uhr|h|[ap]m|[AP]M)\b)?|\d{1,2}(?:\.\d{2})?\s?(?:Uhr|h|[ap]m|[AP]M)\b))?(?:\s*\([^()]{0,80}\))?(?:\s*[:,;·]\s*|\s*[–—-]\s+|\s+(?=[(A-Z\u00c0-\u00de])|$)/;

/** A short name for the note, taken from its own first words. No model is asked. */
export function noteLabel(content: unknown, entity?: unknown, tags?: unknown): string {
  const whole = String(content ?? "").replace(/\s+/g, " ").trim().replace(/^[★*#\s]+/, "");
  // Look at the opening as it was written: "Password: x" must not end up as the label "x".
  if (SECRET_LIKE.test(cut(whole, 200)) || SECRET_LIKE.test(String(entity ?? ""))) return "";
  const undated = whole.replace(/^canon\b[^:]{0,60}:\s*/i, "");
  const text = undated.replace(DATED, "") || undated;
  // Up to the first colon, bracket or end of a sentence, but not at the dot of a date or number.
  const end = /:\s|\s\(|(?<!\d)\.\s|[!?]\s/.exec(text);
  const head = (end ? text.slice(0, end.index) : text).trim();
  const words = Array.isArray(tags) ? tags.filter((tag): tag is string => typeof tag === "string" && tag.trim() !== "").slice(0, 4) : [];
  const name = typeof entity === "string" ? entity.trim() : "";
  const size = Array.from(head).length;
  const label = size >= 3 && size <= 80 ? head
    : words.length ? `${name ? `${name}: ` : ""}${words.join(", ")}`
    : cut(text, 70) !== text ? `${cut(text, 70).replace(/\s+\S*$/, "")} …` : text;
  // The tags are not part of the opening checked above.
  return SECRET_LIKE.test(label) ? "" : cut(label.replace(/[\[\]\s]+/g, " ").trim(), 110);
}

/** Whole characters, so that no emoji is cut in half. */
function cut(text: string, length: number): string {
  return Array.from(text).slice(0, length).join("");
}

export function noteMark(id: number | string, content: unknown, entity?: unknown, tags?: unknown): string {
  const label = noteLabel(content, entity, tags);
  return label ? `[obs${id} · ${label}]` : `[obs${id}]`;
}

const WROTE_OBSERVATION = /^Wrote event (\d+) \(kind=observation\b/;

export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(block => block && typeof block === "object" && typeof (block as any).text === "string" ? (block as any).text : "").join("\n");
}

interface RecordLike { role?: string; content?: unknown; is_error?: unknown; tool_call_id?: string; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: unknown } }> }

/** Follows the records in order; returns the mark when a record confirms a written observation. */
export class NoteMarks {
  private calls = new Map<string, Record<string, unknown>>();

  next(record: RecordLike): string | null {
    for (const call of record.role === "assistant" ? record.tool_calls ?? [] : []) {
      if (!call.id || !/(?:^|_)write$/.test(call.function?.name ?? "")) continue;
      let args: any = {};
      // Arguments the house keeps out of its records (BRAIN_TOOL_REFERENCES) leave a bare number.
      try { args = typeof call.function?.arguments === "string" ? JSON.parse(call.function.arguments) : call.function?.arguments; } catch {}
      this.calls.set(call.id, args && typeof args === "object" ? args : {});
    }
    if (record.role !== "tool" || !record.tool_call_id) return null;
    const args = this.calls.get(record.tool_call_id);
    this.calls.delete(record.tool_call_id);
    const id = args && record.is_error !== true && WROTE_OBSERVATION.exec(resultText(record.content).trim())?.[1];
    if (!args || !id) return null;
    return args.kind === "observation" ? noteMark(id, args.content, args.entity, args.tags) : noteMark(id, "");
  }
}

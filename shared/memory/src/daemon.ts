/**
 * Consolidates memory each night and rests inactive observations.
 * Validates model proposals before applying them; the model has no database access.
 */

import type { Env } from "./index";
import { retryD1Write, type RetryPause } from "./d1-retry";
// Both sides of this import cycle use these functions only at request time.
import { eventVectorIds, ensureEdgesTable, isTemplateSurface, consolidateEvent, bindChunks, storedTags, isCanonEntry } from "./index";

const DEFAULT_LLM_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_LLM_MODEL = "mistralai/mistral-medium-3-5";
// What new houses are set up with and older ones may choose. Still a preview: if the provider
// no longer knows it, the default does the night.
const PREVIEW_LLM_MODEL = "mistralai/mistral-5-nano";
// Integer settings accept decimal digits only; bounds limit cost and invocation time.
export function nightInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "string" || !/^\d+$/.test(value.trim())) return fallback;
  const n = Number(value.trim());
  return Number.isSafeInteger(n) && n >= min && n <= max ? n : fallback;
}
export function nightModel(value: unknown, fallback = DEFAULT_LLM_MODEL): string {
  if (typeof value !== "string") return fallback;
  const model = value.trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(model) ? model : fallback;
}
// Mistral 5 thinks before it answers, and the thinking counts as output: with 8000 tokens nothing was left for the answer.
const thinksFirst = (model: string) => /^mistralai\/mistral-5-/.test(model);
// Only OpenRouter knows this field; an endpoint of the house's own gets the plain request.
export function nightReasoning(model: string, url: string): { reasoning?: { effort: "low" } } {
  return thinksFirst(model) && /^https:\/\/openrouter\.ai\//.test(url) ? { reasoning: { effort: "low" } } : {};
}
export function daemonSettings(env: Pick<Env, "DAEMON_LLM_MODEL" | "DAEMON_MAX_TOKENS" | "DAEMON_TIMEOUT_MS">) {
  const model = nightModel(env.DAEMON_LLM_MODEL);
  return {
    daemon_llm_model: model,
    daemon_max_tokens: nightInteger(env.DAEMON_MAX_TOKENS, thinksFirst(model) ? 32_000 : 8000, 256, 32768),
    daemon_timeout_ms: nightInteger(env.DAEMON_TIMEOUT_MS, thinksFirst(model) ? 300_000 : 120_000, 1000, 300_000),
  };
}

// error_message contains only a fixed class/status, never exception or provider text.
type DaemonErrorCode = "provider_http" | "provider_unreachable" | "provider_timeout" | "provider_response" | "write_failed" | "budget_exhausted" | "unexpected";
class DaemonFailure extends Error {
  constructor(readonly code: DaemonErrorCode, readonly status?: number) {
    super(code + (status === undefined ? "" : ` ${status}`));
  }
}
export function isInvocationBudgetError(error: unknown): boolean {
  return error instanceof DaemonFailure && error.code === 'budget_exhausted'
    || String(error).includes('Invocation subrequest budget exhausted');
}
// Internal diagnostics belong only in this house's Worker log, never in the run trace.
function daemonFailure(error: unknown, code: "unexpected" | "write_failed" = "unexpected"): DaemonFailure {
  if (error instanceof DaemonFailure) return error;
  if (isInvocationBudgetError(error)) return new DaemonFailure('budget_exhausted');
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  console.error("memory daemon failed:", code, detail.slice(0, 500));
  return new DaemonFailure(code);
}
const timeoutError = (error: unknown) => error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name);
export function daemonFailureText(value: unknown): string {
  if (typeof value === "string" && value === value.trim() && /^(provider_http(?: [1-5][0-9]{2})?|provider_unreachable|provider_timeout|provider_response(?: [1-5][0-9]{2})?|write_failed|budget_exhausted|unexpected)$/.test(value)) return value;
  const status = typeof value === "string" ? /^OpenRouter ([1-5][0-9]{2})(?=[: ]|$)/.exec(value)?.[1] : undefined;
  return `details withheld (recorded before 1.0.3)${status ? ` (HTTP ${status})` : ""}`;
}
// A rate-limited or briefly unavailable provider usually recovers within minutes.
// Pauses are unchanged; larger configured timeouts also consume invocation time.
// A timeout is not retried (the default already uses two minutes).
const MODEL_RETRY_STATUSES = new Set([429, 502, 503, 504]);
const MODEL_RETRY_PAUSES_MS = [30_000, 120_000, 300_000];
const MODEL_RETRY_MAX_WAIT_MS = 300_000;
const waitFor: RetryPause = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function retryAfterMs(response: Response): number | undefined {
  const value = response.headers.get("retry-after");
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function callModelWithRetry(
  request: () => Promise<Response>,
  pause: RetryPause,
): Promise<{ response: Response; attempts: number }> {
  for (let attempt = 0; ; attempt++) {
    const response = await request();
    if (response.ok || !MODEL_RETRY_STATUSES.has(response.status) || attempt >= MODEL_RETRY_PAUSES_MS.length) {
      return { response, attempts: attempt + 1 };
    }
    await response.body?.cancel();
    const wait = Math.max(MODEL_RETRY_PAUSES_MS[attempt], retryAfterMs(response) ?? 0);
    await pause(Math.min(wait, MODEL_RETRY_MAX_WAIT_MS));
  }
}

const VISIBLE_KINDS = ["observation", "surface"] as const;
const BACKLOG_CHUNK_SIZE = 100;

interface DaemonInput {
  recent_stream: any[];
  unresolved_old: any[];
  current_mood: any;
  mood_age_hours: number;
  recent_surfaces_engaged: any[];
  backlog_chunk?: any[];
}

interface DaemonOutput {
  decay_modifiers?: { event_id: number; modifier: number; reason: string }[];
  surfaces?: {
    pattern: string;
    observations: string[];
    source_event_ids: number[];
    confidence?: number;       
  }[];
  consolidations?: {
    duplicate_event_ids: number[];
    keep_id: number;
    reason: string;
  }[];
  mood?: {
    label: string;
    summary: string[];
    hot_entities: string[];
    active_surface_count: number;
  };
  resolutions_proposed?: { event_id: number; note: string }[];
  edges_proposed?: { from_event: number; to_event: number; relation: string; strength?: number; reason: string }[];
  notes?: string[];
}


function buildPrompt(input: DaemonInput, mode: "normal" | "backlog", agentName = "the agent"): string {
  const moodAgeNote =
    input.mood_age_hours > 36
      ? `(updated_at: ${input.mood_age_hours.toFixed(0)}h old — please refresh, no urgency)`
      : `(updated_at: ${input.mood_age_hours.toFixed(0)}h old)`;


  return `# You are the nightly memory worker of ${agentName}.

${agentName} keeps its own memory. You work while the agent is not active, once
per night. You structure, evaluate, propose — you do not decide.

Style: terse, factual. No prose, no drama.

# Tonight's tasks

1. **Propose surfaces.** Patterns from the last 7 days that the agent should
   see in the morning. Example: "Five mentions of a recurring topic across six
   days." Format: \`pattern + observations (list) + source_event_ids\` (min. 2,
   max. 7 events) **plus confidence (0.0–1.0)**. Max. 10 surfaces per night.

   Every bullet cites ONE concrete event from the input data (what, when, with
   whom — including the event ID). No characterizations ("the agent shows
   clarity", "X in various situations"), no two identical bullets, no bullet
   that merely restates the pattern — such surfaces are discarded. A pattern
   means: the same topic on different days, named by the topic, not by a trait.

   Confidence scale: 0.9+ = clear repeated pattern from 4+ events. 0.7 = solid
   pattern from 3 events. 0.5 = possible pattern from 2 events. <0.5 = uncertain,
   leave it out. When in doubt estimate lower, not higher.

2. **Consolidation.** Only true duplicates — two observations of the same content
   on the same entity. NEVER thematic summarization. NEVER compaction. When in
   doubt: do not consolidate.

3. **Mood update.** Inner-weather snapshot. **Do not invent a label, do not pick
   from a list, do not copy the example.** Read the \`emotion\` fields of the events
   from the last 24–48h and distill what the agent currently carries. The mood
   is solely an aggregate of the real emotions in the data — not a repeat of the
   previous day. If the emotions of the most recent events shift relative to the
   current mood, the mood shifts with them. \`label\` as comma-separated keywords
   (max 80 chars). \`summary\` as a list of 2–5 bullets. \`hot_entities\` as a
   list of up to 5 names. \`active_surface_count\` as an integer.

4. **Resolution proposals (optional).** When an old unresolved observation has
   been visibly closed off by newer observations, propose a resolution note.
   The agent takes it or leaves it.

5. **Propose causal edges (optional, max 5).** When a cause-and-effect relation
   between two events is EXPLICIT in the text (event B mentions / visibly
   follows from event A), propose an edge: \`from_event --relation--> to_event\`.
   Relations: \`led_to\` (A led to B), \`caused_by\` (A was caused by B),
   \`emotional_consequence_of\` (the feeling in A is a consequence of B). ONLY when
   the connection is in the texts themselves — causality is interpretive, and an
   invented chain is worse than none. The cause is ALWAYS the older event: for
   \`led_to\` from_event must be older than to_event; for \`caused_by\` /
   \`emotional_consequence_of\` to_event must be older. A later event QUOTING an
   earlier one does not make the later one the cause — edges pointing the wrong
   way in time are rejected mechanically. The agent confirms every edge
   individually before it counts. \`reason\` (required): ONE sentence naming the
   passages that support the link. \`strength\` 0.3–0.7 (you propose, you do not
   judge — never above 0.7).

# What you do NOT do

- **Invent nothing.** Every event_id, every pattern, every resolution note must
  come from the input data. No hallucination. When in doubt: leave it out.
- No \`delete\` proposals (not even for obvious junk — the agent decides).
- No thematic summarization. That is compaction, that is loss.
- No content edits on events, except typo fixes flagged as such.
- No advice ("you should...").
- No prose, no dramatization.

(Journals and todos do not enter your input data — you don't have to think about them.)

# Input data

Each event in the streams contains: id, ts, kind, content, entity_name, weight,
emotion, decay_weight, resolved_at, mood_at_write (mood snapshot at write time).
Surfaces additionally carry meta.show_count (how often the agent has already
seen them — high show_count + no engagement = probably uninteresting).

## Last 7 days of events (observation + surface)
${JSON.stringify(input.recent_stream, null, 2)}

## Old unresolved observations (>24h, max 50)
${JSON.stringify(input.unresolved_old, null, 2)}

## Current mood
${JSON.stringify(input.current_mood, null, 2)}
${moodAgeNote}

## Engaged surfaces from the last 7 days (examples of what the agent picks up)
${JSON.stringify(input.recent_surfaces_engaged, null, 2)}

# Output (strict JSON, no surrounding text)

\`\`\`json
{
  "surfaces": [
    {
      "pattern": "Three mentions of a recurring topic",
      "observations": ["ts 2026-04-26: topic appears", "ts 2026-04-27: topic comes back up"],
      "source_event_ids": [12345, 12350],
      "confidence": 0.7
    }
  ],
  "mood": {
    "label": "...",
    "summary": ["...", "..."],
    "hot_entities": ["..."],
    "active_surface_count": 2
  },
  "resolutions_proposed": [
    { "event_id": 12340, "note": "closed by today's conversation" }
  ],
  "edges_proposed": [
    { "from_event": 12345, "to_event": 12350, "relation": "led_to", "strength": 0.5, "reason": "12350 names the fix from 12345 as its trigger" }
  ],
  "consolidations": [
    { "duplicate_event_ids": [12345, 12348], "keep_id": 12345, "reason": "verbatim duplicate" }
  ],
  "notes": ["one short bullet"]
}
\`\`\`

**Order is required:** surfaces → mood → resolutions_proposed → edges_proposed → consolidations → notes.
If tokens get tight, shorten notes before dropping surfaces.

# Format rules

- Valid JSON, no surrounding text, no markdown fences.
- All lists may be empty (\`[]\`); fields may be absent when nothing is proposed.
- \`event_id\` must exist in the input data.
- \`surfaces.observations\`: 2–7 bullets, each max 120 chars.
- \`surfaces.source_event_ids\`: 2–7 IDs, must correspond to the observations.
- \`mood.label\`: max 80 chars, lowercase, comma-separated.
- \`mood.summary\`: list of 2–5 bullets, each max 100 chars.
- \`notes\`: list of up to 5 bullets, each max 100 chars.
- Output language: match what the agent writes in (default English).
- If a surface is not supported by at least 2 real events: leave it out.

Begin your reply directly with \`{\`. No preface, no explanation.`;
}


function validate(raw: unknown): { ok: true; data: DaemonOutput } | { ok: false; reason: string } {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "not an object" };
  const o = raw as any;

  const out: DaemonOutput = {};

  if (o.surfaces !== undefined) {
    if (!Array.isArray(o.surfaces)) return { ok: false, reason: "surfaces not array" };
    out.surfaces = [];
    for (const s of o.surfaces.slice(0, 10)) {
      if (typeof s?.pattern !== "string") continue;
      if (!Array.isArray(s?.observations) || s.observations.length < 2 || s.observations.length > 7) continue;
      if (!Array.isArray(s?.source_event_ids) || s.source_event_ids.length < 2 || s.source_event_ids.length > 7) continue;
      if (!s.source_event_ids.every((x: any) => typeof x === "number")) continue;
      if (isTemplateSurface(String(s.pattern), s.observations.map((x: any) => String(x)))) continue;
      let confidence = typeof s.confidence === "number" ? s.confidence : 0.5;
      if (confidence < 0) confidence = 0;
      if (confidence > 1) confidence = 1;
      out.surfaces.push({
        pattern: String(s.pattern).slice(0, 300),
        observations: s.observations.map((x: string) => String(x).slice(0, 120)),
        source_event_ids: s.source_event_ids,
        confidence,
      });
    }
  }

  if (o.consolidations !== undefined) {
    if (!Array.isArray(o.consolidations)) return { ok: false, reason: "consolidations not array" };
    out.consolidations = [];
    for (const c of o.consolidations.slice(0, 20)) {
      if (!Array.isArray(c?.duplicate_event_ids) || c.duplicate_event_ids.length < 2) continue;
      if (typeof c?.keep_id !== "number") continue;
      if (!c.duplicate_event_ids.includes(c.keep_id)) continue;
      out.consolidations.push({
        duplicate_event_ids: c.duplicate_event_ids,
        keep_id: c.keep_id,
        reason: String(c.reason ?? "").slice(0, 200),
      });
    }
  }

  if (o.mood !== undefined) {
    if (!o.mood || typeof o.mood !== "object") return { ok: false, reason: "mood not object" };
    if (typeof o.mood.label !== "string" || o.mood.label.length > 80) return { ok: false, reason: "mood.label invalid" };
    if (!Array.isArray(o.mood.summary)) return { ok: false, reason: "mood.summary not array" };
    if (!Array.isArray(o.mood.hot_entities)) return { ok: false, reason: "mood.hot_entities not array" };
    out.mood = {
      label: o.mood.label.slice(0, 80),
      summary: o.mood.summary.slice(0, 5).map((x: string) => String(x).slice(0, 100)),
      hot_entities: o.mood.hot_entities.slice(0, 5).map((x: string) => String(x)),
      active_surface_count: Number(o.mood.active_surface_count ?? 0),
    };
  }

  if (o.resolutions_proposed !== undefined) {
    if (!Array.isArray(o.resolutions_proposed)) return { ok: false, reason: "resolutions not array" };
    out.resolutions_proposed = [];
    for (const r of o.resolutions_proposed.slice(0, 20)) {
      if (typeof r?.event_id !== "number") continue;
      if (typeof r?.note !== "string") continue;
      out.resolutions_proposed.push({ event_id: r.event_id, note: String(r.note).slice(0, 300) });
    }
  }

  if (o.edges_proposed !== undefined) {
    if (!Array.isArray(o.edges_proposed)) return { ok: false, reason: "edges not array" };
    const EDGE_RELATIONS = ["led_to", "caused_by", "emotional_consequence_of"];
    out.edges_proposed = [];
    for (const e of o.edges_proposed.slice(0, 5)) {
      if (typeof e?.from_event !== "number" || typeof e?.to_event !== "number") continue;
      if (e.from_event === e.to_event) continue;
      if (!EDGE_RELATIONS.includes(e.relation)) continue;
      if (typeof e.reason !== "string" || !e.reason.trim()) continue;
      const strength = Math.max(0.1, Math.min(0.7, typeof e.strength === "number" ? e.strength : 0.5));
      out.edges_proposed.push({
        from_event: e.from_event, to_event: e.to_event, relation: e.relation,
        strength, reason: String(e.reason).slice(0, 300),
      });
    }
  }

  if (o.notes !== undefined) {
    if (!Array.isArray(o.notes)) return { ok: false, reason: "notes not array" };
    out.notes = o.notes.slice(0, 5).map((x: string) => String(x).slice(0, 100));
  }

  return { ok: true, data: out };
}


// Absorb isolated keyword changes without letting one recurring keyword block a genuine mood shift.
function moodLabelsSimilar(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const tokens = (s: string) =>
    new Set(
      s
        .toLowerCase()
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length >= 3),
    );
  const sa = tokens(a);
  const sb = tokens(b);
  if (sa.size === 0 || sb.size === 0) return false;
  let shared = 0;
  for (const t of sa) if (sb.has(t)) shared++;
  const union = new Set([...sa, ...sb]).size;
  return shared / union >= 0.5;
}


async function daemonWrite<T>(request: () => Promise<T>): Promise<T> {
  try { return await request(); }
  catch (error) { throw daemonFailure(error, "write_failed"); }
}

// Keep retries local to this run so other callers do not repeat unsafe writes.
function daemonRetryDatabase(db: Env["DB"], pause?: RetryPause): Env["DB"] {
  const normalize = (sql: string) => sql.replace(/\s+/g, " ").trim();
  const fixedUpdates = new Set([
    "UPDATE daemon_runs SET finished_at = datetime('now'), ok = 3, error_message = ?, raw_response = ? WHERE id = ?",
    "UPDATE daemon_runs SET finished_at = datetime('now'), ok = 2, error_message = ?, raw_response = ? WHERE id = ?",
    "UPDATE daemon_runs SET raw_response = ? WHERE id = ?",
    "UPDATE daemon_runs SET finished_at = datetime('now'), mode = ?, events_seen = ?, surfaces_proposed = ?, consolidations_proposed = ?, decay_modifiers_proposed = ?, ok = 1 WHERE id = ?",
    "UPDATE mood_state SET mood_label = ?, mood_summary = ?, hot_entities = ?, active_surfaces = ?, pending_label = NULL, pending_summary = NULL, pending_entities = NULL, pending_at = NULL, updated_at = datetime('now'), source = 'daemon' WHERE id = 1",
    "UPDATE mood_state SET mood_summary = ?, hot_entities = ?, active_surfaces = ?, pending_label = NULL, pending_summary = NULL, pending_entities = NULL, pending_at = NULL, updated_at = datetime('now'), source = 'daemon' WHERE id = 1",
    "UPDATE mood_state SET pending_label = ?, pending_summary = ?, pending_entities = ?, pending_at = datetime('now'), active_surfaces = ? WHERE id = 1",
    "UPDATE events_hot SET resolved_at = datetime('now'), resolution_note = ? WHERE id = ? AND kind = 'observation' AND resolved_at IS NULL",
    `UPDATE events_hot SET meta = ?, resolved_at = datetime('now'), resolution_note = ? WHERE id = ? AND NOT COALESCE(${CANON_SQL}, 0)`,
    "UPDATE event_deletions SET tasks = ? WHERE id = ?",
  ]);
  const safe = (sql: string) => fixedUpdates.has(sql)
    || /^DELETE FROM /.test(sql)
    || /^CREATE TABLE IF NOT EXISTS (resolution_proposals|event_edges|event_deletions) \(/.test(sql)
    || /^UPDATE events_hot SET last_accessed_at = datetime\('now'\) WHERE id IN \(\?(,\?)*\)$/.test(sql);

  // Native batch execution must not call wrapped run methods and create nested retry budgets.
  const statements = new WeakMap<D1PreparedStatement, { native: D1PreparedStatement; sql: string }>();
  function wrap(native: D1PreparedStatement, sql: string, binds: unknown[] = []): D1PreparedStatement {
    const wrapped = new Proxy(native, {
      get(target, key) {
        if (key === "bind") return (...values: unknown[]) => wrap(target.bind(...values), sql, values);
        if (key === "run") return () => daemonWrite(async () => {
          if (safe(sql)) return retryD1Write(() => target.run(), { pause });

          let lookup: D1PreparedStatement | undefined;
          if (sql === "INSERT INTO daemon_runs (mode, ok) VALUES ('?', 0)") {
            // The watermark prevents recovery from claiming an older run's row.
            const before = await db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM daemon_runs").first<{ id: number }>();
            lookup = db.prepare("SELECT id FROM daemon_runs WHERE id > ? AND mode = '?' AND ok = 0 AND finished_at IS NULL LIMIT 1").bind(before!.id);
          } else if (sql.startsWith("INSERT INTO events_hot (kind, content, source, weight, meta, embedded)")) {
            // Preserve repeated model output while identifying only a row created by this attempt.
            const before = await db.prepare("SELECT COALESCE(MAX(id), 0) AS id FROM events_hot").first<{ id: number }>();
            if (sql.includes("VALUES ('surface', ?, 'inferred', ?, ?, 0)")) {
              lookup = db.prepare("SELECT id FROM events_hot WHERE id > ? AND kind = 'surface' AND content = ? AND source = 'inferred' AND weight = ? AND meta = ? LIMIT 1").bind(before!.id, ...binds);
            } else if (sql.includes("VALUES ('observation', ?, 'daemon', 'light', ?, 0)")) {
              lookup = db.prepare("SELECT id FROM events_hot WHERE id > ? AND kind = 'observation' AND content = ? AND source = 'daemon' AND weight = 'light' AND meta = ? LIMIT 1").bind(before!.id, ...binds);
            }
          } else if (sql === "INSERT INTO consolidation_proposals (duplicate_ids, keep_id, reason) VALUES (?, ?, ?)") {
            lookup = db.prepare("SELECT id FROM consolidation_proposals WHERE duplicate_ids = ? AND keep_id = ? LIMIT 1").bind(binds[0], binds[1]);
          } else if (sql === "INSERT INTO resolution_proposals (event_id, note) VALUES (?, ?)") {
            lookup = db.prepare("SELECT id FROM resolution_proposals WHERE event_id = ? LIMIT 1").bind(binds[0]);
          } else if (sql.startsWith("INSERT INTO event_edges (from_event, to_event, relation, strength, proposed_by, reason)")) {
            lookup = db.prepare("SELECT id FROM event_edges WHERE from_event = ? AND to_event = ? AND relation = ? LIMIT 1").bind(...binds.slice(0, 3));
          } else if (sql === "INSERT INTO event_deletions (id, tasks) VALUES (?, ?)"
            || sql === "INSERT INTO event_deletions (id, tasks) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET tasks = excluded.tasks") {
            lookup = db.prepare("SELECT id FROM event_deletions WHERE id = ? AND tasks = ? LIMIT 1").bind(...binds);
          }
          if (!lookup) return target.run();
          return retryD1Write(() => target.run(), {
            pause,
            recover: async () => {
              const row = await lookup!.first<{ id: number }>();
              return row ? { success: true, results: [], meta: { last_row_id: Number(row.id) } } as D1Result : undefined;
            },
          });
        });
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    statements.set(wrapped, { native, sql });
    return wrapped;
  }
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), normalize(sql));
      if (key === "batch") return (batch: D1PreparedStatement[]) => {
        const entries = batch.map(statement => statements.get(statement));
        const write = () => target.batch(batch.map((statement, i) => entries[i]?.native ?? statement));
        return daemonWrite(() => entries.every(entry => entry && safe(entry.sql)) ? retryD1Write(write, { pause }) : write());
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export async function runDaemon(env: Env, pause?: RetryPause, modelPause: RetryPause = waitFor): Promise<{ ok: boolean; mode: string; reason?: string }> {
  try { return await runDaemonInternal(env, pause, modelPause); }
  catch (error) {
    // Preflight or failure-record writes can fail before a run can be recorded.
    throw daemonFailure(error);
  }
}

// Nothing new for this many model runs ends the working nights even if the model keeps proposing.
const NIGHTS_AFTER_NEWEST_MAX = 14;
/** A night is quiet when successful model runs in at least two nights (noon to noon) have seen the newest observation and nothing they
 * proposed still waits for its second night: moods, resolutions and merges only take effect when proposed again.
 * The worker's own notes are no news, and imported entries count from the day they came into the house
 * (a date in the future is none). */
async function quietNight(env: Env): Promise<boolean> {
  const row = await env.DB.prepare(
    `SELECT COUNT(DISTINCT date(started_at, '-12 hours')) AS n FROM daemon_runs
     WHERE ok = 1 AND COALESCE(mode, '') <> 'quiet'
       AND started_at > COALESCE((SELECT MAX(MAX(CASE WHEN datetime(ts) <= datetime('now', '+1 day') THEN datetime(ts) ELSE '' END, COALESCE(datetime(migrated_at), ''))) FROM events_hot
                                  WHERE kind = 'observation' AND COALESCE(source, '') <> 'daemon'), '')`,
  ).first<{ n: number }>();
  const runs = row?.n ?? 0;
  if (runs < 2) return false;
  if (runs >= NIGHTS_AFTER_NEWEST_MAX) return true;
  // A proposal has had its second night once a successful run began at least twelve hours after it;
  // failed nights in between do not count, however old the proposal has become.
  const unanswered = (column: string) => `${column} >= (SELECT datetime(MAX(started_at), '-12 hours') FROM daemon_runs WHERE ok = 1 AND COALESCE(mode, '') <> 'quiet')`;
  for (const waiting of [
    `SELECT 1 AS n FROM mood_state WHERE id = 1 AND pending_label IS NOT NULL AND ${unanswered("pending_at")}`,
    `SELECT 1 AS n FROM consolidation_proposals WHERE ${unanswered("proposed_at")} LIMIT 1`,
    `SELECT 1 AS n FROM resolution_proposals WHERE ${unanswered("proposed_at")} LIMIT 1`,
  ]) {
    try { if (await env.DB.prepare(waiting).first()) return false; }
    catch (error) { if (!String(error).includes("no such table")) throw error; }
  }
  return true;
}

/** The scheduled night. Without anything new it records a quiet run and calls no model;
 * a manual run (`POST /daemon/run`) always calls it. */
export async function runNight(env: Env, pause?: RetryPause, modelPause: RetryPause = waitFor): Promise<{ ok: boolean; mode: string; reason?: string }> {
  let quiet = false;
  // If the check itself fails, the ordinary run decides and records what is wrong.
  try { quiet = await quietNight(env); } catch (error) { console.error("quiet-night check failed:", String(error).slice(0, 200)); }
  if (!quiet) return runDaemon(env, pause, modelPause);
  try {
    await env.DB.prepare(
      `INSERT INTO daemon_runs (mode, ok, finished_at, events_seen) VALUES ('quiet', 1, datetime('now'), 0)`,
    ).run();
  } catch (error) { throw daemonFailure(error, "write_failed"); }
  return { ok: true, mode: "quiet", reason: "no new observations" };
}

async function runDaemonInternal(env: Env, pause: RetryPause | undefined, modelPause: RetryPause): Promise<{ ok: boolean; mode: string; reason?: string }> {
  if (!env.OPENROUTER_API_KEY) return { ok: false, mode: "?", reason: "OPENROUTER_API_KEY missing" };
  const invocationBudget = invocationBudgets.get(env.DB);
  env = { ...env, DB: daemonRetryDatabase(env.DB, pause) };

  // Manual and scheduled runs can overwrite each other's proposals; unfinished runs expire after 30 minutes.
  const running = await env.DB.prepare(
    `SELECT id FROM daemon_runs WHERE ok = 0 AND finished_at IS NULL
     AND started_at > datetime('now', '-30 minutes') LIMIT 1`,
  ).first<{ id: number }>();
  if (running) return { ok: false, mode: "?", reason: `daemon already running (run ${running.id})` };

  const runStart = await env.DB.prepare(
    `INSERT INTO daemon_runs (mode, ok) VALUES ('?', 0)`,
  ).run();
  const runId = Number(runStart.meta.last_row_id);
  let failedResponse: string | null = null;

  try {
    await ensureUsedColumns(env);
    const recentStreamRaw = await env.DB.prepare(
      `SELECT id, ts, kind, content, entity_name, emotion, weight, source, resolved_at, decay_weight, mood_at_write, meta
       FROM events_hot
       WHERE ts > datetime('now', '-7 days')
         AND superseded_by IS NULL
         AND kind IN ('observation', 'surface')
       ORDER BY ts DESC`,
    ).all();

    const dedupedStream = recentStreamRaw.results.map((r: any) => {
      let showCount = 0;
      if (r.kind === "surface" && r.meta) {
        try { showCount = JSON.parse(r.meta).show_count ?? 0; } catch {}
      }
      const out: any = {
        id: r.id, ts: r.ts, kind: r.kind, content: r.content, entity_name: r.entity_name,
        emotion: r.emotion, weight: r.weight, source: r.source, resolved_at: r.resolved_at,
        decay_weight: r.decay_weight, mood_at_write: r.mood_at_write,
      };
      if (r.kind === "surface") out.show_count = showCount;
      return out;
    });

    await ensureUsedColumns(env);
    const unresolvedRaw = await env.DB.prepare(
      `SELECT id, ts, kind, content, entity_name, weight, decay_weight, mood_at_write
       FROM events_hot
       WHERE resolved_at IS NULL AND resting_since IS NULL AND superseded_by IS NULL
         AND ts < datetime('now', '-24 hours')
         AND kind = 'observation'
       ORDER BY CASE weight WHEN 'heavy' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END DESC, ts ASC
       LIMIT 50`,
    ).all();

    const moodRow = await env.DB.prepare(`SELECT * FROM mood_state WHERE id = 1`).first<any>();
    const moodUpdated = moodRow ? new Date(moodRow.updated_at.replace(" ", "T") + "Z").getTime() : 0;
    const moodAge = moodUpdated ? (Date.now() - moodUpdated) / 3_600_000 : 9999;

    const surfacesEngagedRaw = await env.DB.prepare(
      `SELECT id, content, resolution_note FROM events_hot
       WHERE kind = 'surface' AND resolved_at IS NOT NULL AND resolved_at > datetime('now', '-7 days')
       LIMIT 30`,
    ).all();

    const input: DaemonInput = {
      recent_stream: dedupedStream,
      unresolved_old: unresolvedRaw.results,
      current_mood: moodRow,
      mood_age_hours: moodAge,
      recent_surfaces_engaged: surfacesEngagedRaw.results,
      backlog_chunk: undefined,
    };


    const mode: "normal" | "backlog" = "normal";
    const prompt = buildPrompt(input, mode, (env as any).AGENT_NAME || "the agent");

    let settings = daemonSettings(env);
    const ask = () => callModelWithRetry(async () => {
      const signal = AbortSignal.timeout(settings.daemon_timeout_ms);
      invocationBudget?.take();
      try {
        return await fetch(env.DAEMON_LLM_URL || DEFAULT_LLM_URL, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model: settings.daemon_llm_model,
            messages: [{ role: "user", content: prompt }],
            response_format: { type: "json_object" },
            temperature: 0.4,
            max_tokens: settings.daemon_max_tokens,
            ...nightReasoning(settings.daemon_llm_model, env.DAEMON_LLM_URL || DEFAULT_LLM_URL),
          }),
          signal,
        });
      } catch (error) {
        throw new DaemonFailure(signal.aborted || timeoutError(error) ? "provider_timeout" : "provider_unreachable");
      }
    }, modelPause);
    let { response: llmResp } = await ask();
    if ([400, 404].includes(llmResp.status) && settings.daemon_llm_model === PREVIEW_LLM_MODEL && !env.DAEMON_LLM_URL) {
      settings = daemonSettings({ ...env, DAEMON_LLM_MODEL: DEFAULT_LLM_MODEL });
      ({ response: llmResp } = await ask());
    }

    // HTTP error bodies are provider diagnostics: never read or store them.
    // Model content from a successful response is the house's own output and may
    // be retained privately to diagnose truncated JSON or invalid proposals.
    if (!llmResp.ok) throw new DaemonFailure("provider_http", llmResp.status);

    let rawText: string = "";
    let parsed: unknown;
    try {
      const llmJson = (await llmResp.json()) as any;
      rawText = llmJson?.choices?.[0]?.message?.content;
      if (typeof rawText !== "string" || !rawText.trim()) throw new Error();
      parsed = JSON.parse(rawText);
    } catch (error) {
      if (typeof rawText === "string" && rawText.length) failedResponse = rawText.slice(0, 8000);
      throw new DaemonFailure(timeoutError(error) ? "provider_timeout" : "provider_response", timeoutError(error) ? undefined : llmResp.status);
    }

    const llmProposed = {
      surfaces: Array.isArray((parsed as any)?.surfaces) ? (parsed as any).surfaces.length : 0,
      consolidations: Array.isArray((parsed as any)?.consolidations) ? (parsed as any).consolidations.length : 0,
      resolutions: Array.isArray((parsed as any)?.resolutions_proposed) ? (parsed as any).resolutions_proposed.length : 0,
      mood: !!(parsed as any)?.mood,
      notes: Array.isArray((parsed as any)?.notes) ? (parsed as any).notes.length : 0,
    };
    console.log(`[daemon] LLM proposed:`, JSON.stringify(llmProposed));

    const validation = validate(parsed);
    if (!validation.ok) {
      failedResponse = rawText.slice(0, 5000);
      throw new DaemonFailure("provider_response", llmResp.status);
    }

    const loggedResponse = `[LLM_PROPOSED]: ${JSON.stringify(llmProposed)}\n\n[RAW]:\n${rawText}`;
    await env.DB.prepare(
      `UPDATE daemon_runs SET raw_response = ? WHERE id = ?`,
    ).bind(loggedResponse.slice(0, 16000), runId).run();


    const out = validation.data;
    let surfacesProposed = 0;
    let consolidationsProposed = 0;
    const decayModsProposed = 0;  
    const touchedIds = new Set<number>();

    if (out.surfaces) {
      const existingSurfaces = await env.DB.prepare(
        `SELECT id, content FROM events_hot
         WHERE kind = 'surface' AND resolved_at IS NULL
           AND ts > datetime('now', '-14 days')`,
      ).all<{ id: number; content: string }>();
      const existingPatterns = new Set(
        existingSurfaces.results.map((s) => s.content.toLowerCase().trim()),
      );

      for (const s of out.surfaces) {
        if (existingPatterns.has(s.pattern.toLowerCase().trim())) continue;

        const placeholders = s.source_event_ids.map(() => "?").join(",");
        const existing = await env.DB.prepare(
          `SELECT id FROM events_hot WHERE id IN (${placeholders})`,
        )
          .bind(...s.source_event_ids)
          .all<{ id: number }>();
        if (existing.results.length < 2) continue;

        const existingIds = existing.results.map((r) => r.id);
        const conf = s.confidence ?? 0.5;
        const surfaceWeight = conf >= 0.7 ? "medium" : "light";

        await env.DB.prepare(
          `INSERT INTO events_hot (kind, content, source, weight, meta, embedded)
           VALUES ('surface', ?, 'inferred', ?, ?, 0)`,
        )
          .bind(
            s.pattern,
            surfaceWeight,
            JSON.stringify({
              observations: s.observations,
              source_event_ids: existingIds,
              show_count: 0,
              confidence: conf,
            }),
          )
          .run();
        for (const sid of existingIds) touchedIds.add(sid);
        surfacesProposed++;
      }
    }

    // Requiring a repeated proposal limits the damage from a single mistaken model response.
    if (out.consolidations) {
      await env.DB.prepare(
        `DELETE FROM consolidation_proposals WHERE proposed_at < datetime('now', '-48 hours')`,
      ).run();

      for (const c of out.consolidations) {
        const dupIds = c.duplicate_event_ids.filter((id) => id !== c.keep_id);
        if (!dupIds.length) continue;
        const sortedDupIds = [...dupIds].sort((a, b) => a - b);
        const dupKey = JSON.stringify(sortedDupIds);

        const existingProposal = await env.DB.prepare(
          `SELECT id FROM consolidation_proposals WHERE duplicate_ids = ? AND keep_id = ? LIMIT 1`,
        )
          .bind(dupKey, c.keep_id)
          .first<{ id: number }>();

        if (!existingProposal) {
          await env.DB.prepare(
            `INSERT INTO consolidation_proposals (duplicate_ids, keep_id, reason) VALUES (?, ?, ?)`,
          )
            .bind(dupKey, c.keep_id, c.reason)
            .run();
          continue;
        }

        // Between proposal and confirmation an event can be archived, merged or deleted; a stale
        // proposal is dropped instead of failing the whole night.
        const hotRow = (id: number) => env.DB.prepare(
          `SELECT kind, tags FROM events_hot WHERE id = ? AND superseded_by IS NULL
            AND COALESCE(json_extract(CASE WHEN json_valid(meta) THEN meta ELSE '{}' END, '$.consolidated_into'), 0) = 0`,
        ).bind(id).first<{ kind: string; tags: string | null }>();
        const hotObservation = async (id: number) => (await hotRow(id))?.kind === "observation";
        // A canon fact is never merged away, not even into a plain entry with the same content.
        const liveDupIds: number[] = [];
        for (const dupId of dupIds) {
          const row = await hotRow(dupId);
          if (row?.kind === "observation" && !isCanonEntry(row)) liveDupIds.push(dupId);
        }
        if (!liveDupIds.length || !(await hotObservation(c.keep_id))) {
          await env.DB.prepare(`DELETE FROM consolidation_proposals WHERE id = ?`)
            .bind(existingProposal.id)
            .run();
          continue;
        }

        for (const dupId of liveDupIds) {
          await consolidateEvent(env, dupId, c.keep_id, c.reason);
          touchedIds.add(dupId);
        }
        touchedIds.add(c.keep_id);

        await env.DB.prepare(`DELETE FROM consolidation_proposals WHERE id = ?`)
          .bind(existingProposal.id)
          .run();

        consolidationsProposed++;
      }
    }

    // A single unusual model response must not change the persistent mood.
    if (out.mood) {
      const cur = moodRow as any;
      const newLabel = out.mood.label;
      const newSummary = JSON.stringify(out.mood.summary);
      const newEntities = JSON.stringify(out.mood.hot_entities);
      const activeSurfaces = JSON.stringify(
        out.surfaces?.map((s) => ({ pattern: s.pattern, observations: s.observations, confidence: s.confidence })) ?? [],
      );

      const pendingFresh =
        cur?.pending_label && cur?.pending_at &&
        (Date.now() - new Date(cur.pending_at.replace(" ", "T") + "Z").getTime()) < 48 * 3600 * 1000;

      const matchesPending =
        pendingFresh &&
        moodLabelsSimilar(newLabel, cur.pending_label);

      if (matchesPending) {
        await env.DB.prepare(
          `UPDATE mood_state
           SET mood_label = ?, mood_summary = ?, hot_entities = ?, active_surfaces = ?,
               pending_label = NULL, pending_summary = NULL, pending_entities = NULL, pending_at = NULL,
               updated_at = datetime('now'), source = 'daemon'
           WHERE id = 1`,
        )
          .bind(newLabel, newSummary, newEntities, activeSurfaces)
          .run();
      } else if (cur?.mood_label === newLabel || moodLabelsSimilar(cur?.mood_label, newLabel)) {
        await env.DB.prepare(
          `UPDATE mood_state
           SET mood_summary = ?, hot_entities = ?, active_surfaces = ?,
               pending_label = NULL, pending_summary = NULL, pending_entities = NULL, pending_at = NULL,
               updated_at = datetime('now'), source = 'daemon'
           WHERE id = 1`,
        )
          .bind(newSummary, newEntities, activeSurfaces)
          .run();
      } else {
        await env.DB.prepare(
          `UPDATE mood_state
           SET pending_label = ?, pending_summary = ?, pending_entities = ?,
               pending_at = datetime('now'),
               active_surfaces = ?
           WHERE id = 1`,
        )
          .bind(newLabel, newSummary, newEntities, activeSurfaces)
          .run();
      }
    }

    // A later run must confirm resolution so one hallucination cannot close an observation.
    if (out.resolutions_proposed) {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS resolution_proposals (
           id INTEGER PRIMARY KEY AUTOINCREMENT,
           event_id INTEGER NOT NULL,
           note TEXT,
           proposed_at TEXT NOT NULL DEFAULT (datetime('now'))
         )`,
      ).run();
      await env.DB.prepare(
        `DELETE FROM resolution_proposals WHERE proposed_at < datetime('now', '-48 hours')`,
      ).run();

      for (const r of out.resolutions_proposed) {
        const existing = await env.DB.prepare(
          `SELECT id FROM resolution_proposals WHERE event_id = ?
           AND proposed_at < datetime('now', '-12 hours') LIMIT 1`,
        )
          .bind(r.event_id)
          .first<{ id: number }>();

        if (!existing) {
          const already = await env.DB.prepare(
            `SELECT id FROM resolution_proposals WHERE event_id = ? LIMIT 1`,
          )
            .bind(r.event_id)
            .first<{ id: number }>();
          if (!already) {
            await env.DB.prepare(
              `INSERT INTO resolution_proposals (event_id, note) VALUES (?, ?)`,
            )
              .bind(r.event_id, String(r.note).slice(0, 300))
              .run();
          }
          continue;
        }

        await env.DB.prepare(
          `UPDATE events_hot
           SET resolved_at = datetime('now'),
               resolution_note = ?
           WHERE id = ? AND kind = 'observation' AND resolved_at IS NULL`,
        )
          .bind(`[daemon] ${r.note}`, r.event_id)
          .run();
        touchedIds.add(r.event_id);
        await env.DB.prepare(`DELETE FROM resolution_proposals WHERE event_id = ?`)
          .bind(r.event_id)
          .run();
      }
    }

    // Edges stay tentative until explicitly confirmed, so they need no repeated model proposal.
    if (out.edges_proposed && out.edges_proposed.length) {
      await ensureEdgesTable(env);
      let edgesTimeRejected = 0;
      for (const e of out.edges_proposed) {
        const { results: ends } = await env.DB.prepare(
          `SELECT id, ts FROM events_hot WHERE id IN (?1, ?2)
           UNION ALL
           SELECT id, ts FROM events_archive WHERE id IN (?1, ?2)`,
        )
          .bind(e.from_event, e.to_event)
          .all<{ id: number; ts: string }>();
        const fromRow = ends.find((r) => r.id === e.from_event);
        const toRow = ends.find((r) => r.id === e.to_event);
        if (!fromRow || !toRow) continue;
        const causeFirst = e.relation === "led_to"
          ? fromRow.ts <= toRow.ts
          : toRow.ts <= fromRow.ts;
        if (!causeFirst) {
          edgesTimeRejected++;
          console.log(`[daemon] edge time-rejected: ${e.from_event} --${e.relation}--> ${e.to_event} (${fromRow.ts} vs ${toRow.ts})`);
          continue;
        }
        await env.DB.prepare(
          `INSERT INTO event_edges (from_event, to_event, relation, strength, proposed_by, reason)
           VALUES (?, ?, ?, ?, 'daemon', ?)
           ON CONFLICT(from_event, to_event, relation) DO NOTHING`,
        )
          .bind(e.from_event, e.to_event, e.relation, e.strength ?? 0.5, e.reason)
          .run();
      }
      if (edgesTimeRejected) console.log(`[daemon] edges time-rejected: ${edgesTimeRejected}/${out.edges_proposed.length}`);
    }

    for (const ids of bindChunks([...touchedIds])) {
      const placeholders = ids.map(() => "?").join(",");
      await env.DB.prepare(
        `UPDATE events_hot SET last_accessed_at = datetime('now') WHERE id IN (${placeholders})`,
      )
        .bind(...ids)
        .run();
    }

    if (out.notes && out.notes.length > 0) {
      for (const note of out.notes) {
        await env.DB.prepare(
          `INSERT INTO events_hot (kind, content, source, weight, meta, embedded)
           VALUES ('observation', ?, 'daemon', 'light', ?, 0)`,
        )
          .bind(note, JSON.stringify({ daemon_note: true, run_id: runId }))
          .run();
      }
    }


    await env.DB.prepare(
      `UPDATE daemon_runs
       SET finished_at = datetime('now'),
           mode = ?,
           events_seen = ?,
           surfaces_proposed = ?,
           consolidations_proposed = ?,
           decay_modifiers_proposed = ?,
           ok = 1
       WHERE id = ?`,
    )
      .bind(
        mode,
        dedupedStream.length,
        surfacesProposed,
        consolidationsProposed,
        decayModsProposed,
        runId,
      )
      .run();

    return { ok: true, mode };
  } catch (e) {
    const failure = daemonFailure(e);
    const ok = failure.code === "provider_response" ? 2 : 3;
    await env.DB.prepare(
      `UPDATE daemon_runs SET finished_at = datetime('now'), ok = ${ok}, error_message = ?, raw_response = ? WHERE id = ?`,
    ).bind(failure.message, failure.code === "provider_response" ? failedResponse : null, runId).run();
    console.error("memory daemon failed:", failure.message);
    return { ok: false, mode: failure.code === "provider_http" || failure.code === "provider_response" ? "normal" : "?", reason: failure.message };
  }
}

const usedColumnsEnsured = new WeakSet<object>();
export async function ensureUsedColumns(env: Env): Promise<void> {
  if (usedColumnsEnsured.has(env.DB)) return;
  const cols = await env.DB.prepare(`PRAGMA table_info(events_hot)`).all();
  const names = new Set((cols.results || []).map((r: any) => String(r.name)));
  const columns: Record<string, string> = { used_count: "REAL DEFAULT 0", last_used_at: "TEXT", injected_count: "REAL DEFAULT 0", last_injected_at: "TEXT", distracting_count: "REAL DEFAULT 0", resting_since: "TEXT", superseded_by: "INTEGER", similar_to: "INTEGER", similarity_checked_at: "TEXT" };
  for (const [name, type] of Object.entries(columns)) {
    if (names.has(name)) continue;
    try { await env.DB.prepare(`ALTER TABLE events_hot ADD COLUMN ${name} ${type}`).run(); }
    catch (error) {
      const current = await env.DB.prepare(`PRAGMA table_info(events_hot)`).all();
      if (!current.results.some((row: any) => row.name === name)) throw error;
    }
  }
  await env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS memory_links_delete AFTER DELETE ON events_hot BEGIN
    UPDATE events_hot SET superseded_by = NULL WHERE superseded_by = OLD.id;
    UPDATE events_hot SET similar_to = NULL WHERE similar_to = OLD.id;
  END`).run();
  await env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS memory_supersession_guard BEFORE UPDATE OF superseded_by ON events_hot WHEN NEW.superseded_by IS NOT NULL BEGIN
    SELECT RAISE(ABORT, 'supersedes: only observations') WHERE NEW.kind != 'observation' OR NOT EXISTS (SELECT 1 FROM events_hot WHERE id = NEW.superseded_by AND kind = 'observation');
    SELECT RAISE(ABORT, 'supersedes: canon requires its key') WHERE COALESCE(NEW.tags, '') LIKE '%"canon"%' OR COALESCE(NEW.tags, '') LIKE '%"canon:%';
    SELECT RAISE(ABORT, 'supersedes: self or cycle') WHERE NEW.superseded_by = NEW.id OR EXISTS (
      WITH RECURSIVE chain(id) AS (SELECT NEW.superseded_by UNION SELECT h.superseded_by FROM events_hot h JOIN chain c ON h.id = c.id WHERE h.superseded_by IS NOT NULL) SELECT 1 FROM chain WHERE id = NEW.id);
  END`).run();
  usedColumnsEnsured.add(env.DB);
}

export async function cancelArchiveAttempts(env: Env, eventId?: number) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)`).run();
  const plans = (await env.DB.prepare(`SELECT id, tasks FROM event_deletions WHERE id < 0`).all<any>()).results;
  for (const plan of plans) {
    const task = JSON.parse(plan.tasks)[0];
    if (task.label !== "archive attempt" || (eventId !== undefined && task.eventId !== eventId)) continue;
    const cancelled = JSON.stringify([{ ...task, cancelled: true }]);
    // Cancelling the intent fences an in-flight writer before its object is removed.
    await env.DB.prepare(`UPDATE event_deletions SET tasks = ? WHERE id = ?`).bind(cancelled, plan.id).run();
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS restored_archive_objects (event_id INTEGER NOT NULL, r2_path TEXT NOT NULL, PRIMARY KEY (event_id, r2_path))`).run();
    const referenced = await env.DB.prepare(`SELECT id FROM events_archive WHERE r2_path = ? UNION ALL SELECT event_id AS id FROM restored_archive_objects WHERE r2_path = ?`).bind(task.key, task.key).first();
    if (!referenced) await env.ARCHIVE.delete(task.key);
    // A cancelled intent remains as a content-free tombstone until its writer acknowledges cleanup.
    if (referenced || task.finished) await env.DB.prepare(`DELETE FROM event_deletions WHERE id = ? AND tasks = ?`).bind(plan.id, cancelled).run();
  }
}

// Match the canon tags recognized by lookup, including unkeyed canon facts.
export const CANON_SQL = `(tags LIKE '%"canon"%' OR tags LIKE '%"canon:%')`;

// A small sequential batch bounds object reads, index reads and database writes.
export const RESTORE_BATCH_SIZE = 10;
export async function archivePayload(env: Env, row: any): Promise<{ value: any; incomplete: boolean; missing?: boolean }> {
  if (!row.r2_path && typeof row.content === "string") return { value: { content: row.content }, incomplete: false };
  // Transport errors must propagate; only absent or unreadable objects permit a summary fallback.
  const object = row.r2_path ? await env.ARCHIVE.get(row.r2_path) : null;
  let value: any = null;
  if (object) {
    const text = await object.text(); // Body transport failures must leave the archive row intact.
    try { value = JSON.parse(text); } catch { /* Fully read, invalid JSON. */ }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) value = {};
  if (typeof value.content !== "string") {
    if (typeof row.content === 'string' && row.content.length > String(row.summary ?? '').length)
      return { value: { ...value, content: row.content }, incomplete: false, missing: !object };
    return { value: { ...value, content: String(row.summary ?? "") }, incomplete: true, missing: !object };
  }
  return { value, incomplete: false };
}

export const RESTORE_MAX_ENTRIES = 150;
export const RESTORE_CALL_BUDGET = 750;
export class InvocationBudget {
  used = 0;
  constructor(readonly limit = RESTORE_CALL_BUDGET) {}
  get remaining() { return this.limit - this.used; }
  take(count = 1) {
    if (count > this.remaining) throw new Error('Invocation subrequest budget exhausted');
    this.used += count;
  }
}
const invocationBudgets = new WeakMap<object, InvocationBudget>();
export function remainingInvocationBudget(env: Env) { return invocationBudgets.get(env.DB)?.remaining ?? RESTORE_CALL_BUDGET; }
export function budgetedEnv(env: Env, budget = new InvocationBudget()): Env {
  if (invocationBudgets.has(env.DB)) return env;
  const statements = new WeakMap<object, any>();
  const wrapStatement = (statement: any): any => {
    const wrapped = new Proxy(statement, { get(target, key) {
      if (key === 'bind') return (...args: any[]) => wrapStatement(target.bind(...args));
      const value = target[key];
      if (typeof value !== 'function') return value;
      return (...args: any[]) => { budget.take(); return value.apply(target, args); };
    } });
    statements.set(wrapped, statement);
    return wrapped;
  };
  const DB = new Proxy(env.DB, { get(target: any, key) {
    // A run must always be closed, including when its work exhausted the budget.
    if (key === 'prepare') return (sql: string) => /^\s*UPDATE\s+daemon_runs\s+SET\s+finished_at\b/i.test(sql) ? target.prepare(sql) : wrapStatement(target.prepare(sql));
    if (key === 'batch') return (items: any[]) => { budget.take(items.length); return target.batch(items.map(s => statements.get(s) ?? s)); };
    const value = target[key];
    return typeof value === 'function' ? (...args: any[]) => { budget.take(); return value.apply(target, args); } : value;
  } });
  invocationBudgets.set(DB, budget);
  const service = (object: any) => object && new Proxy(object, { get(target, key) {
    const value = target[key];
    return typeof value === 'function' ? (...args: any[]) => { budget.take(); return value.apply(target, args); } : value;
  } });
  return { ...env, DB, ARCHIVE: service(env.ARCHIVE), VECTORS: service(env.VECTORS), AI: service(env.AI) };
}

export const RESTORE_TIME_MS = 20_000;
export async function restoreArchive(env: Env, eventIds?: number[], force = false) {
  env = budgetedEnv(env);
  const budget = invocationBudgets.get(env.DB)!;
  if (budget.remaining < 100) return { restored: 0, repaired: 0, skipped: 0, failed: 0, incomplete: 0, remaining: null, stopped_reason: 'Restoration deferred: invocation subrequest budget exhausted', checked_ids: [] as number[], errors: [] };
  await ensureUsedColumns(env);
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS event_deletions (id INTEGER PRIMARY KEY, tasks TEXT NOT NULL)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS restored_archive_objects (event_id INTEGER NOT NULL, r2_path TEXT NOT NULL, PRIMARY KEY (event_id, r2_path))`).run();
  const report = { restored: 0, repaired: 0, skipped: 0, failed: 0, incomplete: 0, remaining: 0, stopped_reason: null as string | null, checked_ids: [] as number[], errors: [] as { id: number; reason: string }[] };
  const changedIds = new Set<number>();
  // Evenly spaced ranks cover the eligible stock, not just its oldest prefix.
  const probes = force ? [] : (await env.DB.prepare(`WITH eligible AS (
    SELECT *, ROW_NUMBER() OVER (ORDER BY id) - 1 AS rank, COUNT(*) OVER () AS total
    FROM events_archive WHERE r2_path IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM events_hot WHERE events_hot.id = events_archive.id)
    AND NOT EXISTS (SELECT 1 FROM event_deletions WHERE event_deletions.id = events_archive.id)
    ${eventIds?.length ? `AND id IN (${eventIds.map(() => '?').join(',')})` : ''}
  ), slots AS (SELECT value AS slot FROM json_each('[0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19]'))
    SELECT * FROM eligible WHERE total <= 20 OR rank IN (SELECT CAST(slot * (total - 1) / 19 AS INTEGER) FROM slots)
    ORDER BY id LIMIT 20`).bind(...(eventIds ?? [])).all<any>()).results;
  report.checked_ids = probes.map(row => row.id);
  const payloads = new Map<number, Awaited<ReturnType<typeof archivePayload>>>();
  const payloadErrors = new Map<number, unknown>();
  for (const row of probes) {
    try { payloads.set(row.id, await archivePayload(env, row)); }
    catch (error) { payloadErrors.set(row.id, error); }
  }
  if (probes.length >= 5 && probes.every(r => payloads.get(r.id)?.missing)) {
    report.stopped_reason = `All sampled archive objects are missing; check the archive bucket binding (checked IDs: ${report.checked_ids.join(', ')}); use force=1 only if the objects are known to be lost`;
    report.remaining = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM events_archive`).first<any>())?.n ?? 0;
    return report;
  }
  const incompleteRows = (await env.DB.prepare(`SELECT h.*, r.r2_path FROM events_hot h JOIN restored_archive_objects r ON r.event_id = h.id
    WHERE json_valid(h.meta) AND json_extract(h.meta, '$.restore_incomplete') = 1
    AND NOT COALESCE(json_extract(h.meta, '$.restore_edited'), 0)
    AND (CASE WHEN json_type(h.meta, '$.restore_summary') IS NULL THEN h.last_engaged_at IS NULL ELSE h.content = json_extract(h.meta, '$.restore_summary') END)
    AND NOT EXISTS (SELECT 1 FROM event_deletions d WHERE d.id = h.id)
    ORDER BY COALESCE(json_extract(h.meta, '$.restore_attempted_at'), ''), h.id LIMIT 10`).all<any>()).results;
  for (const row of incompleteRows) {
    try {
      const meta = JSON.parse(row.meta);
      if (meta.restore_edited || (meta.restore_summary === undefined ? row.last_engaged_at != null : row.content !== meta.restore_summary)) continue;
      // Persist before the read so transport failures rotate too.
      const attemptedMeta = JSON.stringify({ ...meta, restore_attempted_at: new Date().toISOString() });
      const attempt = await env.DB.prepare('UPDATE events_hot SET meta = ? WHERE id = ? AND meta = ?')
        .bind(attemptedMeta, row.id, row.meta).run();
      if (!attempt.meta.changes) continue;
      row.meta = attemptedMeta;
      const payload = await archivePayload(env, { ...row, content: null });
      if (payload.incomplete) {
        await env.DB.prepare(`UPDATE events_hot SET meta = json_set(meta, '$.restore_retry_missing', ?, '$.restore_retry_invalid', ?) WHERE id = ? AND meta = ?`)
          .bind(payload.missing ? 1 : 0, payload.missing ? 0 : 1, row.id, row.meta).run();
        continue;
      }
      delete meta.restore_incomplete; delete meta.restore_summary;
      meta.embedding_failed = true;
      const result = await env.DB.prepare(`UPDATE events_hot SET content = ?, meta = ?, embedded = 0, similar_to = NULL, similarity_checked_at = NULL
        WHERE id = ? AND content = ? AND meta = ? AND NOT EXISTS (SELECT 1 FROM event_deletions WHERE id = ?)`)
        .bind(payload.value.content, JSON.stringify(meta), row.id, row.content, row.meta, row.id).run();
      report.repaired += result.meta.changes ?? 0;
      if (result.meta.changes) changedIds.add(row.id);
    } catch (error) { report.failed++; report.errors.push({ id: row.id, reason: String(error) }); }
  }
  const started = Date.now();
  let visited = 0, priority = 2, cursor = 0;
  while (visited < RESTORE_MAX_ENTRIES && budget.remaining >= 100 && Date.now() - started < RESTORE_TIME_MS) {
    const rows = (await env.DB.prepare(`SELECT a.*, COALESCE(${CANON_SQL}, 0) AS priority,
      EXISTS (SELECT 1 FROM events_hot h WHERE h.id = a.id) AS restore_hot_exists
      FROM events_archive a WHERE (EXISTS (SELECT 1 FROM events_hot h WHERE h.id = a.id) OR NOT EXISTS (SELECT 1 FROM event_deletions d WHERE d.id = a.id))
      ${eventIds?.length ? `AND a.id IN (${eventIds.map(() => '?').join(',')})` : ''}
      AND (COALESCE(${CANON_SQL}, 0) < ? OR (COALESCE(${CANON_SQL}, 0) = ? AND a.id > ?))
      ORDER BY priority DESC, a.id LIMIT ?`).bind(...(eventIds ?? []), priority, priority, cursor, RESTORE_BATCH_SIZE).all<any>()).results;
    if (!rows.length) break;
    for (const row of rows) {
      if (visited >= RESTORE_MAX_ENTRIES || budget.remaining < 100 || Date.now() - started >= RESTORE_TIME_MS) break;
      visited++; priority = row.priority; cursor = row.id;
      try {
        let incomplete = false;
        const statements: D1PreparedStatement[] = [];
        if (!row.restore_hot_exists) {
          if (payloadErrors.has(row.id)) throw payloadErrors.get(row.id);
          const payload = payloads.get(row.id) ?? await archivePayload(env, row);
          incomplete = payload.incomplete;
          const fields = ["kind", "content", "entity_name", "entity_type", "emotion", "weight", "source", "certainty", "tags", "resolved_at", "resolution_note", "mood_at_write", "meta"];
          const restored: any = { ...row };
          for (const field of fields) if (Object.prototype.hasOwnProperty.call(payload.value, field)) restored[field] = payload.value[field];
          for (const field of ["tags", "meta"]) if (restored[field] != null && typeof restored[field] !== "string") restored[field] = JSON.stringify(restored[field]);
          let meta: any;
          try { meta = JSON.parse(restored.meta ?? "{}"); } catch { meta = { archive_meta: restored.meta }; }
          if (!meta || typeof meta !== "object" || Array.isArray(meta)) meta = { archive_meta: meta };
          if (incomplete) {
            meta.restore_incomplete = true; meta.restore_summary = restored.content;
            if (!payload.missing) meta.restore_retry_invalid = true;
          }
          const ids = eventVectorIds(row.id, restored.content, restored.entity_name);
          const found = new Set<string>();
          // Bound checks for exceptionally long entries; the existing retry can rebuild them.
          for (let start = 0; start < Math.min(ids.length, 80); start += 20) {
            for (const vector of await env.VECTORS.getByIds(ids.slice(start, start + 20))) found.add(vector.id);
          }
          const expected = ids.length === 2 ? ids.slice(0, 1) : ids.slice(1);
          const embedded = found.has(`event-${row.id}`) || expected.every(id => found.has(id)) ? 1 : 0;
          if (!embedded && !["journal", "goal"].includes(restored.kind)) meta.embedding_failed = true;
          restored.meta = Object.keys(meta).length ? JSON.stringify(meta) : null;
          restored.tags = storedTags(restored.tags);
          const neverRest = /"canon(?:"|:)/i.test(restored.tags ?? "");
          statements.push(env.DB.prepare(`INSERT INTO events_hot
            (id, ts, ${fields.join(", ")}, embedded, salience, resting_since)
            SELECT ?, ?, ${fields.map(() => "?").join(", ")}, ?, NULL, ?
            WHERE EXISTS (SELECT 1 FROM events_archive WHERE id = ? AND r2_path IS ?)
            AND NOT EXISTS (SELECT 1 FROM event_deletions WHERE id = ?)
            ON CONFLICT(id) DO NOTHING`)
            .bind(row.id, row.ts, ...fields.map(field => restored[field] ?? null), embedded,
              neverRest ? null : row.archived_at ?? new Date().toISOString(), row.id, row.r2_path, row.id));
        }
        statements.push(
          env.DB.prepare(`INSERT OR IGNORE INTO restored_archive_objects (event_id, r2_path)
            SELECT id, r2_path FROM events_archive WHERE id = ? AND r2_path IS NOT NULL
            AND EXISTS (SELECT 1 FROM events_hot WHERE id = ?)
            AND (? OR NOT EXISTS (SELECT 1 FROM event_deletions WHERE id = ?))`).bind(row.id, row.id, row.restore_hot_exists, row.id),
          env.DB.prepare(`DELETE FROM events_archive WHERE id = ? AND EXISTS (SELECT 1 FROM events_hot WHERE id = ?)
            AND (? OR NOT EXISTS (SELECT 1 FROM event_deletions WHERE id = ?))`).bind(row.id, row.id, row.restore_hot_exists, row.id));
        // A legacy replacement blocked by the archive duplicate cannot be resumed safely.
        // Clear only replacement plans here, never a deletion or consolidation plan.
        if (row.restore_hot_exists) statements.push(env.DB.prepare(`DELETE FROM event_deletions WHERE id = ?
          AND NOT EXISTS (SELECT 1 FROM events_archive WHERE id = ?)
          AND EXISTS (SELECT 1 FROM json_each(tasks) WHERE json_extract(value, '$.replacement') = 1)
          AND NOT EXISTS (SELECT 1 FROM json_each(tasks) WHERE json_extract(value, '$.replacement_version') IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM json_each(tasks) WHERE json_extract(value, '$.label') = 'consolidation')`).bind(row.id, row.id));
        const results = await env.DB.batch(statements);
        if (!row.restore_hot_exists && results[0].meta.changes) {
          changedIds.add(row.id);
          report.restored++;
          if (incomplete) report.incomplete++;
        }
        else report.skipped++;
      } catch (error) {
        report.failed++;
        report.errors.push({ id: row.id, reason: error instanceof Error ? error.message : "Restoration failed" });
        console.error("Memory restore failed for event", row.id, error);
      }
    }
  }
  if (budget.remaining < 100) report.stopped_reason = 'Restoration stopped: invocation subrequest budget reserved for later maintenance';
  report.remaining = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM events_archive`).first<{ n: number }>())?.n ?? 0;
  if (changedIds.size) {
    try { await updateSalience(env, [...changedIds]); }
    catch (error) { console.error("Memory restore salience update failed:", error); }
  }
  return report;
}

async function updateSalience(env: Env, eventIds?: number[]) {
  if (eventIds && !eventIds.length) return;
  // One JSON binding keeps targeted restoration below D1's parameter limit.
  const statement = env.DB.prepare(
    `UPDATE events_hot SET salience =
       (CASE weight WHEN 'heavy' THEN 2.0 WHEN 'medium' THEN 1.0 ELSE 0.5 END)
       * (1.0 + 0.3 * (CASE WHEN emotion IS NOT NULL AND emotion != '' THEN 0.5 ELSE 0.0 END))
       * (CASE certainty WHEN 'known' THEN 1.0 WHEN 'believed' THEN 0.9 ELSE 0.7 END)
       * (0.3 + 0.7 * exp(-(julianday('now') - julianday(ts)) / 30.0))
       * (1.0 + ln(1.0 + COALESCE(access_count, 0)))
       * (1.0 + 1.5 * ln(1.0 + min(COALESCE(used_count, 0), 12.0)))
       ${eventIds ? 'WHERE id IN (SELECT value FROM json_each(?))' : ''}`,
  );
  await (eventIds ? statement.bind(JSON.stringify(eventIds)) : statement).run();
}

export async function runMechanicalDecay(env: Env) {
  const report = { ok: true, resting: 0, restore: null as Awaited<ReturnType<typeof restoreArchive>> | null, failed: [] as { id: number | null; error: string }[] };
  try {
    await cancelArchiveAttempts(env);
  } catch (error) {
    report.ok = false;
    console.error("memory pending archive cleanup failed:", error);
    report.failed.push({ id: null, error: "Pending archive cleanup failed" });
    return report;
  }
  await ensureUsedColumns(env);
  // SQLite SET expressions read old values, so salience needs a separate update after counter decay.
  await env.DB.prepare(
    `UPDATE events_hot SET access_count      = COALESCE(access_count, 0) * 0.97,
                           used_count        = COALESCE(used_count, 0) * 0.99,
                           injected_count    = COALESCE(injected_count, 0) * 0.99,
                           distracting_count = COALESCE(distracting_count, 0) * 0.99`,
  ).run();
  await updateSalience(env);

  // Tags stored in an older form (a bare word, a list encoded twice) become a plain list,
  // so the canon test in SQL and the one in code read every entry alike.
  // A small share each night, canon first; a failure here must not stop the resting pass.
  try {
    const oddTags = (await env.DB.prepare(`SELECT id, tags FROM events_hot WHERE tags IS NOT NULL AND NOT (json_valid(tags) AND json_type(tags) = 'array') ORDER BY (tags LIKE '%canon%') DESC, id LIMIT 40`).all<{ id: number; tags: string }>()).results;
    if (oddTags.length) await env.DB.batch(oddTags.map(row => env.DB.prepare(`UPDATE events_hot SET tags = ? WHERE id = ? AND tags IS ?`).bind(storedTags(row.tags), row.id, row.tags)));
  } catch (error) { console.error("memory tag rewrite deferred:", error instanceof Error ? error.message : error); }

  // A canon fact is never merged. One that an earlier night merged into another entry stands on its own again.
  try {
    await env.DB.prepare(`UPDATE events_hot SET meta = json_remove(meta, '$.consolidated_into', '$.consolidation_reason'), resolved_at = NULL, resolution_note = NULL
      WHERE kind = 'observation' AND json_valid(meta) AND json_extract(meta, '$.consolidated_into') IS NOT NULL
        AND resolution_note LIKE 'merged into event %' AND ${CANON_SQL}`).run();
  } catch (error) { console.error("canon unmerge deferred:", error instanceof Error ? error.message : error); }

  // Every touch channel protects an observation. Only canon never rests.
  await env.DB.prepare(`UPDATE events_hot SET resting_since = NULL WHERE resting_since IS NOT NULL AND superseded_by IS NULL AND ${CANON_SQL}`).run();
  const result = await env.DB.prepare(`UPDATE events_hot SET resting_since = datetime('now')
    WHERE kind = 'observation' AND resting_since IS NULL
      AND superseded_by IS NULL AND NOT COALESCE(${CANON_SQL}, 0)
      AND julianday(ts) < julianday('now', '-21 days')
      AND (last_searched_at IS NULL OR julianday(last_searched_at) < julianday('now', '-28 days'))
      AND (last_engaged_at IS NULL OR julianday(last_engaged_at) < julianday('now', '-28 days'))
      AND (last_used_at IS NULL OR julianday(last_used_at) < julianday('now', '-28 days'))
      AND (last_injected_at IS NULL OR julianday(last_injected_at) < julianday('now', '-28 days'))`).run();
  report.resting = result.meta.changes ?? 0;
  report.restore = await restoreArchive(env);
  report.ok = report.restore.failed === 0;
  return report;
}

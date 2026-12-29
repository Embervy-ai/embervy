// Compact, fair per-hit formatting for Lore `find`, query-focused excerpts for
// long entries (especially todos), full on-demand loading by ID, keyset cursors,
// and chunk reference parsing for Chronicle `recall`.

import { isStoredName, SEARCH_STOP_WORD } from "./search-words";

export const DEFAULT_BUDGET_NORMAL = 700;
export const DEFAULT_BUDGET_TODO = 360;

// Inner-space kinds are never searchable or retrievable via find/enumerate/event_id.
export const INNER_SPACE_KINDS = new Set(["journal", "goal", "wunsch", "faden"]);

const isHighSurrogate = (s: string, i: number): boolean => {
  if (i < 0 || i >= s.length) return false;
  const c = s.charCodeAt(i);
  return c >= 0xd800 && c <= 0xdbff;
};

const isLowSurrogate = (s: string, i: number): boolean => {
  if (i < 0 || i >= s.length) return false;
  const c = s.charCodeAt(i);
  return c >= 0xdc00 && c <= 0xdfff;
};

function safeStart(s: string, pos: number): number {
  let p = Math.min(Math.max(pos, 0), s.length);
  if (p > 0 && p < s.length && isLowSurrogate(s, p)) p -= 1;
  return p;
}

export function safeEnd(s: string, pos: number): number {
  let p = Math.min(Math.max(pos, 0), s.length);
  if (p > 0 && p < s.length && isHighSurrogate(s, p - 1)) p -= 1;
  return p;
}

export function isIsoDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function extractQueryTerms(query: string): string[] {
  if (!query || typeof query !== "string") return [];
  const cleaned = query
    .replace(/["'()*:^~]/g, " ")
    .toLowerCase()
    .split(/[\s,.;!?/\\|[\]{}]+/)
    .map((w) => w.trim())
    .filter(
      (w) =>
        w.length >= 2 &&
        !SEARCH_STOP_WORD.test(w),
    );
  return [...new Set(cleaned)].slice(0, 12);
}

// Preserves original case of query tokens for case-aware LIKE variants.
export function extractQueryTermsRaw(query: string): string[] {
  if (!query || typeof query !== "string") return [];
  const raw = query
    .replace(/["'()*:^~]/g, " ")
    .split(/[\s,.;!?/\\|[\]{}]+/)
    .map((w) => w.trim())
    .filter(
      (w) =>
        w.length >= 2 &&
        !SEARCH_STOP_WORD.test(w),
    );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of raw) {
    const k = w.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(w);
    }
    if (out.length >= 12) break;
  }
  return out;
}

// Extract a query-focused excerpt within maxChars. Returns the full text
// unchanged when it already fits within the budget.
export function extractFocusedExcerpt(
  text: string,
  query: string,
  maxChars: number,
): { excerpt: string; truncated: boolean; fullLength: number } {
  const full = text ?? "";
  if (full.length <= maxChars) {
    return { excerpt: full, truncated: false, fullLength: full.length };
  }

  const terms = extractQueryTerms(query);
  if (terms.length > 0) {
    const low = full.toLowerCase();
    const positions: number[] = [];
    for (const t of terms) {
      let idx = low.indexOf(t);
      let count = 0;
      while (idx !== -1 && count < 8) {
        positions.push(idx);
        idx = low.indexOf(t, idx + t.length);
        count++;
      }
    }
    if (positions.length > 0) {
      positions.sort((a, b) => a - b);
      const lead = Math.floor(maxChars * 0.25);
      let bestStart = Math.max(0, positions[0] - lead);
      let bestScore = -1;
      for (const pos of positions) {
        const ws = Math.max(0, pos - lead);
        const we = Math.min(full.length, ws + maxChars);
        const sub = low.slice(ws, we);
        let distinct = 0;
        for (const t of terms) if (sub.includes(t)) distinct++;
        if (distinct > bestScore) {
          bestScore = distinct;
          bestStart = ws;
        }
      }

      let s = bestStart;
      if (s > 0) {
        const nextSpace = full.indexOf(" ", s);
        if (nextSpace !== -1 && nextSpace < s + 30 && nextSpace < full.length - 50) {
          s = nextSpace + 1;
        }
      }
      let e = Math.min(full.length, s + maxChars);
      if (e < full.length) {
        const lastSpace = full.lastIndexOf(" ", e);
        if (lastSpace > s + Math.floor(maxChars * 0.6)) e = lastSpace;
      }
      s = safeStart(full, s);
      e = safeEnd(full, e);
      const body = full.slice(s, e).replace(/\s+/g, " ").trim();
      const prefix = s > 0 ? "…" : "";
      const suffix = e < full.length ? "…" : "";
      return { excerpt: `${prefix}${body}${suffix}`, truncated: true, fullLength: full.length };
    }
  }

  let e = safeEnd(full, maxChars);
  const lastSpace = full.lastIndexOf(" ", e);
  if (lastSpace > Math.floor(maxChars * 0.6)) e = safeEnd(full, lastSpace);
  const body = full.slice(0, e).replace(/\s+/g, " ").trim();
  return { excerpt: `${body}…`, truncated: true, fullLength: full.length };
}

export interface FindHitLike {
  id: number;
  ts?: string | null;
  kind?: string | null;
  weight?: string | null;
  entity_name?: string | null;
  content?: string | null;
  summary?: string | null;
  tags?: string | string[] | null;
  resting_since?: string | null;
  resolved_at?: string | null;
  superseded_by?: number | null;
  found_via?: number[];
  similar_entries?: Array<{ id: number; ts: string }>;
  similar_count?: number;
  content_truncated?: boolean;
}

function parseTagList(tags: unknown): string[] {
  if (Array.isArray(tags)) return tags.filter((t): t is string => typeof t === "string" && t.length > 0);
  if (typeof tags === "string" && tags.trim()) {
    try {
      const parsed = JSON.parse(tags);
      if (Array.isArray(parsed)) return parsed.filter((t): t is string => typeof t === "string" && t.length > 0);
    } catch {
      return [];
    }
  }
  return [];
}

export function hitBudget(kind: string | null | undefined, override?: number): number {
  if (typeof override === "number" && Number.isFinite(override)) {
    return Math.min(Math.max(Math.trunc(override), 120), 4000);
  }
  return kind === "todo" ? DEFAULT_BUDGET_TODO : DEFAULT_BUDGET_NORMAL;
}

// Formats one hit with a fair per-hit text budget: short entries stay intact,
// long todos and observations become query-focused excerpts with an on-demand
// load hint (`find(event_id=...)`).
export function formatFindHit(
  h: FindHitLike,
  query: string,
  opts?: { isArchive?: boolean; budget?: number },
): string {
  const budget = hitBudget(h.kind, opts?.budget);
  const raw = h.content ?? h.summary ?? "";
  const { excerpt, truncated, fullLength } = extractFocusedExcerpt(raw, query, budget);
  const tags = parseTagList(h.tags);
  const flags: string[] = [];
  if (opts?.isArchive) flags.push("[archive]");
  if (h.resting_since) flags.push("[resting]");
  if (h.resolved_at) flags.push("[resolved]");
  if (h.superseded_by) flags.push(`[superseded by ${h.superseded_by}]`);
  if (h.found_via?.length) flags.push(`[found via ${h.found_via.join(", ")}]`);

  const headerParts = [
    `[${h.id}]`,
    ...flags,
    h.ts ?? "—",
    `(${h.kind ?? "event"}/${h.weight ?? "medium"})`,
    h.entity_name ?? "—",
  ];
  if (tags.length) headerParts.push(`[${tags.slice(0, 6).join(", ")}]`);

  const lines: string[] = [`${headerParts.join(" ")}\n${excerpt}`];
  if (truncated || h.content_truncated) {
    lines.push(`  [truncated: ${excerpt.length}/${fullLength} chars — full entry: find(event_id=${h.id})]`);
  }
  if (h.similar_entries?.length) {
    lines.push(
      `  Similar: ${h.similar_entries.map((r) => `[${r.id}] ${r.ts}`).join("; ")} (${h.similar_count} older)`,
    );
  }
  return lines.join("\n");
}

export function formatFullEvent(row: FindHitLike & { emotion?: string | null }, sourceTable: "events_hot" | "events_archive"): string {
  const tags = parseTagList(row.tags);
  const metaParts: string[] = [
    `[#${row.id}]`,
    row.ts ?? "—",
    `(${row.kind ?? "event"}/${row.weight ?? "medium"})`,
    row.entity_name ?? "—",
  ];
  if (sourceTable === "events_archive") metaParts.push("[archive]");
  if (row.resting_since) metaParts.push(`[resting since ${row.resting_since}]`);
  if (row.resolved_at) metaParts.push(`[resolved ${row.resolved_at}]`);
  if (row.superseded_by) metaParts.push(`[superseded by #${row.superseded_by}]`);
  if (row.content_truncated) metaParts.push("[incomplete archive payload — showing stored summary only]");
  if (row.emotion) metaParts.push(`emotion=${row.emotion}`);
  if (tags.length) metaParts.push(`tags=[${tags.join(", ")}]`);
  const body = row.content ?? row.summary ?? "";
  return `${metaParts.join(" ")}\n\n${body}`;
}

export interface KeysetCursor {
  ts: string;
  id: number;
  shown: number;
  /** Fingerprint of everything listed so far, so that a replaced entry shows even when the count stays. */
  seen: string;
  changed: boolean;
}

export function encodeKeysetCursor(c: KeysetCursor, fp: string): string {
  const payload = JSON.stringify({ ts: c.ts, id: c.id, n: c.shown, s: c.seen, c: c.changed, fp });
  const bytes = new TextEncoder().encode(payload);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function decodeKeysetCursor(cursor: string, expectedFp: string): KeysetCursor | null {
  try {
    const norm = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? norm : norm + "=".repeat(4 - (norm.length % 4));
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (
      !parsed ||
      typeof parsed.ts !== "string" ||
      parsed.ts.length > 64 ||
      typeof parsed.id !== "number" ||
      !Number.isSafeInteger(parsed.id) ||
      parsed.id < 0 ||
      parsed.id > 100_000_000 ||
      typeof parsed.n !== "number" ||
      !Number.isSafeInteger(parsed.n) ||
      parsed.n < 0 ||
      parsed.n > 1_000_000 ||
      parsed.fp !== expectedFp
    ) {
      return null;
    }
    return { ts: parsed.ts, id: parsed.id, shown: parsed.n, seen: String(parsed.s ?? ""), changed: parsed.c === true };
  } catch {
    return null;
  }
}

// D1 rejects LIKE patterns longer than 50 bytes ("LIKE or GLOB pattern too complex").
// Escape LIKE wildcards and cap at 44 UTF-8 bytes (leaving room for surrounding %...%).
export function escapeLike(term: string): string {
  const escaped = term.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
  const enc = new TextEncoder();
  if (enc.encode(escaped).length <= 44) return escaped;
  let out = "";
  let bytes = 0;
  for (const ch of escaped) {
    const b = enc.encode(ch).length;
    if (bytes + b > 44) break;
    out += ch;
    bytes += b;
  }
  return out.replace(/\\+$/, (m) => (m.length % 2 === 1 ? m.slice(0, -1) : m));
}

// SQLite LIKE is ASCII case-insensitive only; expand non-ASCII terms (e.g. umlauts)
// across original, lower, capitalized, and upper forms.
export function likeTermVariants(term: string): string[] {
  const clean = term.trim();
  if (!clean) return [];
  if (!/[^\x00-\x7f]/.test(clean)) return [escapeLike(clean)];
  const low = clean.toLowerCase();
  const cap = low.charAt(0).toUpperCase() + low.slice(1);
  const up = clean.toUpperCase();
  return [...new Set([clean, low, cap, up].map(escapeLike).filter(Boolean))];
}

export function fingerprintParts(parts: unknown[]): string {
  const s = JSON.stringify(parts);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

const CHUNK_REF = /^(.+\.md)(?:#|_chunk_)(\d{1,6})$/u;

// Parses "Session_12.md#4" or "Session_12.md_chunk_4" into { filename, index }.
export function parseChunkRef(ref: string): { filename: string; index: number } | null {
  if (typeof ref !== "string") return null;
  const s = ref.trim();
  const match = s.match(CHUNK_REF);
  return match && isStoredName(match[1]) ? { filename: match[1], index: parseInt(match[2], 10) } : null;
}

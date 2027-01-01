// Turn/paragraph/sentence-aware chunking, strict date-range filtering, and
// complete chronological enumeration (POST /enumerate) for the Chronicle worker.
//
// Backward-compatible: existing chunks in R2/Vectorize/FTS5 stay untouched.
// chunkSmart applies to new uploads; /enumerate queries existing FTS5 + files
// tables and R2 headers without requiring any re-embedding.

import { boundedBody } from "../../memory/src/request-input";
import { listingWords, SEARCH_STOP_WORD, UNSPACED } from "../../memory/src/search-words";

export interface SmartChunkOptions {
  targetSize?: number;
  maxSize?: number;
  minSize?: number;
  overlap?: number;
}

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

// Require Unicode letters or digits so whitespace and terminal frame residue
// cannot crowd meaningful passages out of reranked results.
export function hasSubstance(chunk: string): boolean {
  return (chunk.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 3;
}

/** Something was said: letters, numbers or an emoji, but not a rule of dashes. */
const hasAnyWordChar = (chunk: string): boolean => /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(chunk);

function safeEnd(text: string, pos: number): number {
  let p = Math.min(Math.max(pos, 0), text.length);
  if (p > 0 && p < text.length && isHighSurrogate(text, p - 1)) p -= 1;
  return p;
}

function safeStart(text: string, pos: number): number {
  let p = Math.min(Math.max(pos, 0), text.length);
  if (p > 0 && p < text.length && isLowSurrogate(text, p)) p -= 1;
  return p;
}

// Pick the cleanest split point near targetSize within [minSize, maxSize]:
// 1. Paragraph break (\n\n)
// 2. Sentence ending (. ! ? … followed by whitespace/newline)
// 3. Single newline (\n)
// 4. Word boundary (space/tab)
// 5. Hard surrogate-safe split at targetSize (only for unbroken blobs like base64)
function pickSplitEnd(text: string, start: number, targetSize: number, minSize: number, maxSize: number): number {
  const remaining = text.length - start;
  if (remaining <= maxSize) return text.length;

  const minPos = start + Math.min(minSize, targetSize);
  const maxPos = Math.min(start + maxSize, text.length);
  const ideal = Math.min(start + targetSize, maxPos);

  const pickBest = (candidates: number[]): number | null => {
    if (!candidates.length) return null;
    let best = candidates[0];
    let bestScore = Infinity;
    for (const pos of candidates) {
      const dist = Math.abs(pos - ideal) + (pos > ideal ? 40 : 0);
      if (dist < bestScore) {
        bestScore = dist;
        best = pos;
      }
    }
    return safeEnd(text, best);
  };

  const windowStr = text.slice(minPos, maxPos);

  const paraCands: number[] = [];
  for (let idx = windowStr.indexOf("\n\n"); idx !== -1; idx = windowStr.indexOf("\n\n", idx + 2)) {
    const abs = minPos + idx + 2;
    if (abs > start && abs <= maxPos) paraCands.push(abs);
  }
  const para = pickBest(paraCands);
  if (para !== null) return para;

  const sentCands: number[] = [];
  const sentRe = /[.!?…][)"'»“”]*[\s\n]+/g;
  let m: RegExpExecArray | null;
  while ((m = sentRe.exec(windowStr)) !== null) {
    const abs = minPos + m.index + m[0].length;
    if (abs > start && abs <= maxPos) sentCands.push(abs);
  }
  const sent = pickBest(sentCands);
  if (sent !== null) return sent;

  const lineCands: number[] = [];
  for (let idx = windowStr.indexOf("\n"); idx !== -1; idx = windowStr.indexOf("\n", idx + 1)) {
    const abs = minPos + idx + 1;
    if (abs > start && abs <= maxPos) lineCands.push(abs);
  }
  const line = pickBest(lineCands);
  if (line !== null) return line;

  const wordCands: number[] = [];
  const wordRe = /[ \t]+/g;
  while ((m = wordRe.exec(windowStr)) !== null) {
    const abs = minPos + m.index + m[0].length;
    if (abs > start && abs <= maxPos) wordCands.push(abs);
  }
  const word = pickBest(wordCands);
  if (word !== null) return word;

  const hard = safeEnd(text, ideal);
  return hard > start ? hard : Math.min(text.length, start + Math.max(2, targetSize));
}

// Pick a clean sentence/paragraph/line overlap start inside a long block
// without ever starting mid-word. Always advances past prevStart.
function pickOverlapStart(text: string, prevStart: number, end: number, overlap: number): number {
  if (overlap <= 0 || end >= text.length) return end;
  const minAdvance = prevStart + Math.max(1, Math.floor((end - prevStart) * 0.45));
  const wideStart = Math.max(minAdvance, end - Math.max(Math.round(overlap * 1.8), 280));
  if (wideStart < end) {
    const wide = text.slice(wideStart, end);
    const wideLimit = Math.max(1, wide.length - 30);
    const wideHead = wide.slice(0, wideLimit);
    const targetRel = Math.max(0, wide.length - overlap);
    const pickClosest = (positions: number[]): number | null => {
      if (!positions.length) return null;
      let best = positions[0];
      let bestDist = Infinity;
      for (const pos of positions) {
        const d = Math.abs(pos - targetRel);
        if (d < bestDist) { bestDist = d; best = pos; }
      }
      return safeStart(text, wideStart + best);
    };

    const paras: number[] = [];
    for (let i = wideHead.indexOf("\n\n"); i !== -1; i = wideHead.indexOf("\n\n", i + 2)) {
      if (i + 2 < wide.length) paras.push(i + 2);
    }
    const pHit = pickClosest(paras);
    if (pHit !== null && pHit > prevStart && pHit < end) return pHit;

    const sents: number[] = [];
    const sentRe = /[.!?…][)"'»“”]*[\s\n]+/g;
    let sm: RegExpExecArray | null;
    while ((sm = sentRe.exec(wideHead)) !== null) {
      const rel = sm.index + sm[0].length;
      if (rel < wide.length - 20) sents.push(rel);
    }
    const sHit = pickClosest(sents);
    if (sHit !== null && sHit > prevStart && sHit < end) return sHit;

    const lines: number[] = [];
    for (let i = wideHead.indexOf("\n"); i !== -1; i = wideHead.indexOf("\n", i + 1)) {
      if (i + 1 < wide.length - 20) lines.push(i + 1);
    }
    const lHit = pickClosest(lines);
    if (lHit !== null && lHit > prevStart && lHit < end) return lHit;
  }

  return safeStart(text, end);
}

function splitReadable(text: string, targetSize: number, minSize: number, maxSize: number, overlap: number): string[] {
  const out: string[] = [];
  let start = 0, taken = 0, lead = "";
  while (start < text.length) {
    start = safeStart(text, start);
    const end = pickSplitEnd(text, start, targetSize, minSize, maxSize);
    const piece = text.slice(start, end).trim();
    if (piece) {
      // Short answers such as "No", "OK" or "42" and emojis join their neighbour, without what the overlap already brought there.
      if (hasSubstance(piece)) {
        out.push(lead ? `${lead}\n${piece}` : piece);
        lead = "";
      } else {
        const fresh = text.slice(Math.max(start, taken), end).trim();
        if (hasAnyWordChar(fresh)) {
          if (out.length) out[out.length - 1] = `${out[out.length - 1]}\n${fresh}`;
          else lead = lead ? `${lead}\n${fresh}` : fresh;
        }
      }
      taken = end;
    }
    if (end >= text.length) break;
    // A lead goes in front of the next piece whole, so nothing of it may come again.
    const next = lead ? end : pickOverlapStart(text, start, end, overlap);
    start = next > start ? next : end;
  }
  // Nothing but short answers between long rows of signs: they are still answers.
  if (lead) out.push(lead);
  return out;
}

const TURN_SPLIT_RE = /\r?\n[ \t]*---[ \t]*\r?\n/;

export function chunkSmart(content: string, opts: SmartChunkOptions = {}): string[] {
  const targetSize = Math.max(200, opts.targetSize ?? 1000);
  const maxSize = Math.max(targetSize, opts.maxSize ?? Math.round(targetSize * 1.28));
  const minSize = Math.max(100, Math.min(targetSize, opts.minSize ?? Math.round(targetSize * 0.55)));
  const overlap = Math.max(0, Math.min(Math.floor(targetSize / 3), opts.overlap ?? 150));

  if (!content || !content.trim()) return [];
  const trimmedWhole = content.trim();
  if (trimmedWhole.length <= targetSize) {
    return hasSubstance(trimmedWhole) ? [trimmedWhole] : [];
  }

  const rawSegments = content.split(TURN_SPLIT_RE);
  if (rawSegments.length <= 1) {
    return splitReadable(content, targetSize, minSize, maxSize, overlap);
  }

  // Keep short meaningful dialogue turns ("No", "OK", "42") so they merge with neighbors instead of vanishing.
  const segments: string[] = [];
  for (let i = 0; i < rawSegments.length; i++) {
    const trimmed = rawSegments[i].trim();
    if (!trimmed || !hasAnyWordChar(trimmed)) continue;
    segments.push(trimmed);
  }
  if (!segments.length) return [];

  const out: string[] = [];
  let acc = "";

  const flush = () => {
    const t = acc.trim();
    if (!t) {
      acc = "";
      return;
    }
    if (hasSubstance(t)) {
      out.push(t);
    } else if (hasAnyWordChar(t) && out.length > 0) {
      out[out.length - 1] = `${out[out.length - 1]}\n\n---\n\n${t}`;
    }
    acc = "";
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isHeader = i === 0 && /^#\s+\[/.test(seg) && /SESSION=|DATE=/.test(seg);

    if (isHeader && seg.length >= 180) {
      if (seg.length <= maxSize) {
        if (hasSubstance(seg)) out.push(seg);
      } else {
        out.push(...splitReadable(seg, targetSize, minSize, maxSize, overlap));
      }
      continue;
    }

    if (seg.length > maxSize) {
      // If a leading short turn (like "No") sat in acc before a huge turn, keep it attached to the front.
      if (acc && !hasSubstance(acc) && hasAnyWordChar(acc)) {
        const prefix = acc.trim();
        acc = "";
        out.push(...splitReadable(`${prefix}\n\n---\n\n${seg}`, targetSize, minSize, maxSize, overlap));
      } else {
        flush();
        out.push(...splitReadable(seg, targetSize, minSize, maxSize, overlap));
      }
      continue;
    }

    if (!acc) {
      acc = seg;
      continue;
    }

    const combinedLen = acc.length + 7 + seg.length;
    const allowShortMerge = !hasSubstance(seg) && combinedLen <= Math.round(maxSize * 1.15);
    if (combinedLen <= targetSize || (combinedLen <= maxSize && acc.length < Math.round(targetSize * 0.7)) || allowShortMerge) {
      acc = `${acc}\n\n---\n\n${seg}`;
    } else if (!hasSubstance(acc)) {
      // A short answer stands before what follows it; alone it would find no passage to join.
      out.push(...splitReadable(`${acc}\n\n---\n\n${seg}`, targetSize, minSize, maxSize, overlap));
      acc = "";
    } else {
      flush();
      acc = seg;
    }
  }
  flush();
  return out;
}

export function isIsoDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export interface DateFilter {
  from: string | null;
  to: string | null;
}

export function parseDateFilter(
  dateFrom: unknown,
  dateTo: unknown,
  opts?: { maxSpanDays?: number },
): { ok: true; filter: DateFilter | null } | { ok: false; error: string } {
  if (dateFrom === undefined && dateTo === undefined) return { ok: true, filter: null };
  if (dateFrom === null && dateTo === null) return { ok: true, filter: null };
  const from = dateFrom === undefined || dateFrom === null || dateFrom === "" ? null : dateFrom;
  const to = dateTo === undefined || dateTo === null || dateTo === "" ? null : dateTo;
  if (from !== null && !isIsoDay(from)) {
    return { ok: false, error: "Invalid dateFrom (expected valid YYYY-MM-DD)" };
  }
  if (to !== null && !isIsoDay(to)) {
    return { ok: false, error: "Invalid dateTo (expected valid YYYY-MM-DD)" };
  }
  if (from && to && from > to) {
    return { ok: false, error: "Invalid date range (dateFrom must be <= dateTo)" };
  }
  if (from && to && opts?.maxSpanDays) {
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000;
    if (days > opts.maxSpanDays) {
      return { ok: false, error: `Date range exceeds ${opts.maxSpanDays} days` };
    }
  }
  if (!from && !to) return { ok: true, filter: null };
  return { ok: true, filter: { from, to } };
}

export function extractQueryTerms(query: string): string[] {
  const cleaned = query
    .replace(/["'()*:^~]/g, " ")
    .toLowerCase()
    .split(/[\s,.;!?/\\|[\]{}]+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !SEARCH_STOP_WORD.test(w));
  return [...new Set(cleaned)].slice(0, 12);
}

export function compactSnippet(text: string, query: string, maxChars = 180): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;

  const terms = query ? extractQueryTerms(query) : [];
  if (terms.length > 0) {
    const low = flat.toLowerCase();
    const hitPositions: number[] = [];
    for (const t of terms) {
      let idx = low.indexOf(t);
      let count = 0;
      while (idx !== -1 && count < 6) {
        hitPositions.push(idx);
        idx = low.indexOf(t, idx + t.length);
        count++;
      }
    }
    if (hitPositions.length > 0) {
      hitPositions.sort((a, b) => a - b);
      let bestStart = Math.max(0, hitPositions[0] - Math.floor(maxChars * 0.25));
      let bestScore = -1;
      for (const pos of hitPositions) {
        const winStart = Math.max(0, pos - Math.floor(maxChars * 0.25));
        const winEnd = Math.min(flat.length, winStart + maxChars);
        const sub = low.slice(winStart, winEnd);
        let distinct = 0;
        for (const t of terms) if (sub.includes(t)) distinct++;
        if (distinct > bestScore) {
          bestScore = distinct;
          bestStart = winStart;
        }
      }
      let s = bestStart;
      if (s > 0) {
        const ws = flat.indexOf(" ", s);
        if (ws !== -1 && ws < s + 25 && ws < flat.length - 40) s = ws + 1;
      }
      let e = Math.min(flat.length, s + maxChars);
      if (e < flat.length) {
        const ws = flat.lastIndexOf(" ", e);
        if (ws > s + Math.floor(maxChars * 0.6)) e = ws;
      }
      s = safeStart(flat, s);
      e = safeEnd(flat, e);
      const prefix = s > 0 ? "…" : "";
      const suffix = e < flat.length ? "…" : "";
      return `${prefix}${flat.slice(s, e).trim()}${suffix}`;
    }
  }

  let e = safeEnd(flat, maxChars);
  const ws = flat.lastIndexOf(" ", e);
  if (ws > Math.floor(maxChars * 0.6)) e = safeEnd(flat, ws);
  return `${flat.slice(0, e).trim()}…`;
}

export function headerFacts(head: string): { themes: string | null; summary: string | null; key_moments: string | null } {
  const grab = (key: string): string | null => {
    const m = head.match(new RegExp(`^${key}=(.+)$`, "m"));
    const v = m ? m[1].trim() : "";
    return v && v !== "—" && v !== "-" ? v : null;
  };
  return {
    themes: grab("THEMES"),
    summary: grab("SUMMARY"),
    key_moments: grab("KEY_MOMENTS"),
  };
}

// A real mark stands alone on its line; one quoted inside a sentence is only talk about it.
const NOTE_MARK = /^\[obs(\d+)(?: · ([^\]\n]{1,240}))?\]$/gm;

/** What the agent noted itself while a session ran: the archive carries the marks in its text. */
export async function noteMarksByFile(env: { FTS: D1Database }, files: string[]): Promise<Map<string, Map<number, string>> | null> {
  const found = new Map<string, Map<number, string>>();
  const names = [...new Set(files)];
  for (let i = 0; i < names.length; i += 80) {
    const part = names.slice(i, i + 80);
    try {
      // The prefix keeps this to the few passages with a mark instead of reading every one.
      const res = await env.FTS.prepare(
        `SELECT filename, content FROM chunks WHERE chunks MATCH 'content : obs*' AND content GLOB '*[[]obs[0-9]*' AND filename IN (${part.map(() => "?").join(",")})`,
      ).bind(...part).all<{ filename: string; content: string }>();
      for (const row of res.results ?? []) for (const m of row.content.matchAll(NOTE_MARK)) {
        const marks = found.get(row.filename) ?? new Map<number, string>();
        if (!marks.get(Number(m[1]))) marks.set(Number(m[1]), (m[2] ?? "").trim());
        found.set(row.filename, marks);
      }
    } catch (error) {
      console.warn("note marks unavailable:", error);
      return null;
    }
  }
  return found;
}

export function sessionNotes(files: string[], byFile: Map<string, Map<number, string>>): string[] {
  const all = new Map<number, string>();
  for (const file of files) for (const [id, label] of byFile.get(file) ?? []) if (!all.get(id)) all.set(id, label);
  return [...all].sort((a, b) => a[0] - b[0]).map(([id, label]) => `obs${id} ${label}`.trim());
}

export interface EnumerateScope {
  sql: string;
  params: (string | number)[];
  visible: (filename: string) => boolean;
}

export interface EnumerateEnv {
  FTS: {
    prepare: (sql: string) => {
      bind: (...args: any[]) => {
        all: <T = any>() => Promise<{ results?: T[] }>;
        first: <T = any>() => Promise<T | null>;
      };
    };
  };
  R2: {
    get: (key: string, opts?: any) => Promise<{ text: () => Promise<string> } | null>;
  };
}

export interface EnumerateHelpers {
  ensureGraphSchema: (env: any) => Promise<void>;
  ensureDeletionSchema: (env: any) => Promise<void>;
  escapeFtsQuery: (q: string) => string;
  filenameScope: (prefix: unknown) => EnumerateScope | null;
  chunkIndexOf: (id: string) => number;
}

// Keyset ordering tuple so deletions between pages never skip or repeat surviving entries.
interface EnumOrderKey {
  d: string;  // date ("" when absent)
  s: number;  // session number
  pr: string; // prefix
  pt: number; // part number
  f: string;  // filename
  i: number;  // chunk index
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareOrderKeys(a: EnumOrderKey, b: EnumOrderKey, dirSign: 1 | -1): number {
  const ea = a.d ? 0 : 1;
  const eb = b.d ? 0 : 1;
  if (ea !== eb) return ea - eb;
  if (a.d !== b.d) return cmpStr(a.d, b.d) * dirSign;
  if (a.s !== b.s) return (a.s - b.s) * dirSign;
  if (a.pr !== b.pr) return cmpStr(a.pr, b.pr) * dirSign;
  if (a.pt !== b.pt) return a.pt - b.pt;
  if (a.f !== b.f) return cmpStr(a.f, b.f);
  return a.i - b.i;
}

/** Where a page ended, how much was listed up to there, its fingerprint, and whether an earlier page already saw a change. */
interface PageMark { key: EnumOrderKey; shown: number; seen: string; changed: boolean }

function encodeKeysetCursor(mark: PageMark, fp: string): string {
  const payload = JSON.stringify({ k: mark.key, fp, n: mark.shown, s: mark.seen, c: mark.changed });
  const bytes = new TextEncoder().encode(payload);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function decodeKeysetCursor(cursor: string, expectedFp: string): PageMark | null {
  try {
    const norm = cursor.replace(/-/g, "+").replace(/_/g, "/");
    const pad = norm.length % 4 === 0 ? norm : norm + "=".repeat(4 - (norm.length % 4));
    const bin = atob(pad);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    const k = parsed?.k;
    if (
      !parsed ||
      parsed.fp !== expectedFp ||
      !k ||
      typeof k.d !== "string" || k.d.length > 16 ||
      typeof k.s !== "number" || !Number.isSafeInteger(k.s) ||
      typeof k.pr !== "string" || k.pr.length > 128 ||
      typeof k.pt !== "number" || !Number.isSafeInteger(k.pt) ||
      typeof k.f !== "string" || k.f.length > 128 ||
      typeof k.i !== "number" || !Number.isSafeInteger(k.i) || k.i < -1 ||
      !Number.isSafeInteger(parsed.n) || parsed.n < 0
    ) {
      return null;
    }
    return { key: k as EnumOrderKey, shown: parsed.n, seen: String(parsed.s ?? ""), changed: parsed.c === true };
  } catch {
    return null;
  }
}

function simpleFingerprint(parts: unknown[]): string {
  const s = JSON.stringify(parts);
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

interface RawMatchRow {
  filename: string;
  chunk_id: string;
  content: string;
  date: string | null;
  prefix: string | null;
  session: number | null;
  part: number | null;
  chunk_idx: number;
}

interface FileEnumRow {
  filename: string;
  prefix: string;
  session: number;
  part: number;
  date: string | null;
  total_chunks: number;
}

const MAX_ENUMERATE_BODY_BYTES = 64 * 1024;

export async function handleEnumerate(
  request: Request,
  env: EnumerateEnv,
  corsHeaders: Record<string, string>,
  helpers: EnumerateHelpers,
): Promise<Response> {
  const jsonHeaders = { ...corsHeaders, "Content-Type": "application/json" };
  const rawBytes = await boundedBody(request, MAX_ENUMERATE_BODY_BYTES);
  if (rawBytes instanceof Response) {
    for (const [k, v] of Object.entries(corsHeaders)) rawBytes.headers.set(k, v);
    return rawBytes;
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), { status: 400, headers: jsonHeaders });
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return new Response(JSON.stringify({ error: "JSON body must be an object" }), { status: 400, headers: jsonHeaders });
  }
  const body = parsedBody as {
    query?: unknown;
    dateFrom?: unknown;
    dateTo?: unknown;
    filenamePrefix?: unknown;
    dedupe?: unknown;
    order?: unknown;
    limit?: unknown;
    cursor?: unknown;
    snippetChars?: unknown;
  };

  const rawQuery = typeof body.query === "string" ? body.query.slice(0, 2000).trim() : "";
  const parsedDate = parseDateFilter(body.dateFrom, body.dateTo);
  if (!parsedDate.ok) {
    return new Response(JSON.stringify({ error: parsedDate.error }), { status: 400, headers: jsonHeaders });
  }
  const dateFilter = parsedDate.filter;

  const scope = helpers.filenameScope(body.filenamePrefix);
  if (!scope) {
    return new Response(JSON.stringify({ error: "Invalid filenamePrefix" }), { status: 400, headers: jsonHeaders });
  }
  const hasPrefix = typeof body.filenamePrefix === "string" && body.filenamePrefix.length > 0;

  if (!rawQuery && !dateFilter && !hasPrefix) {
    return new Response(
      JSON.stringify({ error: "At least one of query, dateFrom/dateTo, or filenamePrefix is required for /enumerate" }),
      { status: 400, headers: jsonHeaders },
    );
  }

  const dedupeRaw = body.dedupe ?? "none";
  if (dedupeRaw !== "none" && dedupeRaw !== "file" && dedupeRaw !== "session") {
    return new Response(JSON.stringify({ error: "Invalid dedupe (none | file | session)" }), { status: 400, headers: jsonHeaders });
  }
  const dedupe: "none" | "file" | "session" = dedupeRaw;

  const orderRaw = body.order ?? "asc";
  if (orderRaw !== "asc" && orderRaw !== "desc") {
    return new Response(JSON.stringify({ error: "Invalid order (asc | desc)" }), { status: 400, headers: jsonHeaders });
  }
  const order: "asc" | "desc" = orderRaw;
  const dirSign: 1 | -1 = order === "desc" ? -1 : 1;

  const limitNum = Number(body.limit ?? 25);
  const limit = Number.isFinite(limitNum) ? Math.min(Math.max(Math.trunc(limitNum), 1), 50) : 25;

  const snippetNum = Number(body.snippetChars ?? 180);
  const snippetChars = Number.isFinite(snippetNum) ? Math.min(Math.max(Math.trunc(snippetNum), 60), 400) : 180;

  const fp = simpleFingerprint([rawQuery, dateFilter?.from ?? null, dateFilter?.to ?? null, body.filenamePrefix ?? null, dedupe, order]);
  let mark: PageMark | null = null;
  if (body.cursor !== undefined && body.cursor !== null && body.cursor !== "") {
    if (typeof body.cursor !== "string") {
      return new Response(JSON.stringify({ error: "Invalid cursor" }), { status: 400, headers: jsonHeaders });
    }
    mark = decodeKeysetCursor(body.cursor, fp);
    if (!mark) {
      return new Response(JSON.stringify({ error: "Cursor does not match query/filter parameters" }), { status: 400, headers: jsonHeaders });
    }
  }

  await helpers.ensureGraphSchema(env);
  await helpers.ensureDeletionSchema(env);

  // A period can only list files whose day is known. What it leaves out is counted, so "complete" is never a guess.
  const undated = async (): Promise<number> => {
    if (!dateFilter) return 0;
    const row = await env.FTS.prepare(
      `SELECT (SELECT COUNT(*) FROM files f WHERE length(COALESCE(f.date, '')) <> 10${scopeSqlFor("f")}${aliveSqlFor("f")})
            + (SELECT COUNT(DISTINCT m.filename) FROM chunk_map m WHERE NOT EXISTS (SELECT 1 FROM files x WHERE x.filename = m.filename)${scopeSqlFor("m")}${aliveSqlFor("m")}) AS n`,
    ).bind(...scope.params, ...scope.params).first<{ n: number }>();
    return row?.n ?? 0;
  };

  /** Files that search knows and the file list does not; a listing of files would pass them over. */
  const unlisted = async (): Promise<number> => {
    if (dateFilter) return 0;
    const row = await env.FTS.prepare(
      `SELECT COUNT(DISTINCT m.filename) AS n FROM chunk_map m WHERE NOT EXISTS (SELECT 1 FROM files x WHERE x.filename = m.filename)${scopeSqlFor("m")}${aliveSqlFor("m")}`,
    ).bind(...scope.params).first<{ n: number }>();
    return row?.n ?? 0;
  };
  /** Files added, removed or replaced before the cursor move what lies behind it: the pages no longer add up. */
  const paged = <T extends { orderKey: EnumOrderKey; files: string[] }>(all: T[], amount: (entry: T) => number) => {
    const rest = mark ? all.filter((entry) => compareOrderKeys(entry.orderKey, mark!.key, dirSign) > 0) : all;
    const before = all.length - rest.length, page = rest.slice(0, limit), shown = before + page.length;
    const seen = (count: number) => simpleFingerprint(all.slice(0, count).map((entry) => [entry.orderKey, entry.files.length, amount(entry)]));
    const changed = mark !== null && (mark.changed || mark.shown !== before || mark.seen !== seen(before));
    const last = page[page.length - 1];
    const next = rest.length > limit && last ? encodeKeysetCursor({ key: last.orderKey, shown, seen: seen(shown), changed }, fp) : null;
    return { page, hasMore: rest.length > limit, next, shown, changed };
  };

  const scopeSqlFor = (alias: string) => scope.sql.replace(/\bfilename\b/g, `${alias}.filename`);
  const aliveSqlFor = (alias: string) =>
    ` AND NOT EXISTS (SELECT 1 FROM rag_deletions d WHERE d.filename = ${alias}.filename)` +
    ` AND NOT EXISTS (SELECT 1 FROM rag_generations g WHERE g.filename = ${alias}.filename AND g.deleted != 0)`;

  // Case A: Date-range or prefix listing without a query (chronological session/file inventory)
  if (!rawQuery) {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (dateFilter) {
      where.push("length(f.date) = 10");
      if (dateFilter.from) { where.push("f.date >= ?"); params.push(dateFilter.from); }
      if (dateFilter.to) { where.push("f.date <= ?"); params.push(dateFilter.to); }
    } else {
      where.push("1=1");
    }
    const dir = order === "desc" ? "DESC" : "ASC";

    const res = await env.FTS.prepare(
      `SELECT f.filename, f.prefix, f.session, f.part, f.date, f.total_chunks
       FROM files f
       WHERE ${where.join(" AND ")}${scopeSqlFor("f")}${aliveSqlFor("f")}
       ORDER BY
         CASE WHEN f.date IS NULL OR f.date = '' THEN 1 ELSE 0 END ASC,
         f.date ${dir}, f.session ${dir}, f.prefix ${dir}, f.part ASC, f.filename ASC
       LIMIT 5001`,
    ).bind(...params, ...scope.params).all<FileEnumRow>();

    const allFiles = res.results ?? [];
    const truncatedScan = allFiles.length > 5000;
    const rows = allFiles.slice(0, 5000).filter((r) => scope.visible(r.filename));
    const totalRaw = rows.length;

    interface PeriodGroup {
      key: string;
      primary: FileEnumRow;
      orderKey: EnumOrderKey;
      files: string[];
      total_chunks: number;
    }

    const fileOrderKey = (r: FileEnumRow): EnumOrderKey => ({
      d: r.date ?? "",
      s: r.session ?? 0,
      pr: r.prefix ?? "",
      pt: r.part ?? 0,
      f: r.filename,
      i: r.total_chunks > 0 ? 0 : -1,
    });

    const groups: PeriodGroup[] = [];
    if (dedupe === "session") {
      const byKey = new Map<string, PeriodGroup>();
      for (const r of rows) {
        const k = r.session > 0 ? `${r.prefix}#${r.session}` : r.filename;
        const g = byKey.get(k);
        if (!g) {
          const ng: PeriodGroup = { key: k, primary: r, orderKey: fileOrderKey(r), files: [r.filename], total_chunks: r.total_chunks };
          byKey.set(k, ng);
          groups.push(ng);
        } else {
          g.files.push(r.filename);
          g.total_chunks += r.total_chunks;
          const replacePrimary =
            (g.primary.total_chunks <= 0 && r.total_chunks > 0) ||
            ((r.total_chunks > 0 || g.primary.total_chunks <= 0) && r.part < g.primary.part);
          if (replacePrimary) {
            g.primary = r;
            g.orderKey = fileOrderKey(r);
          }
        }
      }
      // Re-sort groups after primary updates so session chronology stays exact.
      groups.sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey, dirSign));
    } else {
      for (const r of rows) {
        groups.push({ key: r.filename, primary: r, orderKey: fileOrderKey(r), files: [r.filename], total_chunks: r.total_chunks });
      }
    }

    const total = groups.length;
    const { page, hasMore, next: nextCursor, shown, changed } = paged(groups, (group) => group.total_chunks);
    const notesByFile = await noteMarksByFile(env, page.flatMap((group) => group.files));

    const items = await Promise.all(
      page.map(async (g) => {
        let facts = { themes: null as string | null, summary: null as string | null, key_moments: null as string | null };
        try {
          const obj = await env.R2.get(`originals/${g.primary.filename}`, { range: { offset: 0, length: 2400 } });
          if (obj) facts = headerFacts(await obj.text());
        } catch {
          // Optional header
        }
        const snippetParts = [facts.themes, facts.summary].filter(Boolean);
        const hasChunks = g.total_chunks > 0;
        return {
          source: hasChunks ? `${g.primary.filename}#0` : g.primary.filename,
          chunk_id: hasChunks ? `${g.primary.filename}_chunk_0` : null,
          filename: g.primary.filename,
          chunk_index: hasChunks ? 0 : null,
          date: g.primary.date,
          session: g.primary.session,
          total_chunks: g.total_chunks,
          files: g.files,
          match_count: g.files.length,
          themes: facts.themes,
          summary: facts.summary,
          notes: notesByFile ? sessionNotes(g.files, notesByFile) : [],
          // One line stands for a whole session here: the summary must not fall behind the topics.
          snippet: snippetParts.length ? compactSnippet(snippetParts.join(" — "), "", body.snippetChars === undefined ? 420 : snippetChars) : "",
        };
      }),
    );

    return new Response(
      JSON.stringify({
        mode: "enumerate",
        query: "",
        date_filter: dateFilter,
        dedupe,
        order,
        total,
        ...(notesByFile ? {} : { notes_unavailable: true }),
        total_raw: totalRaw,
        undated_files: await undated(),
        unlisted_files: await unlisted(),
        shown,
        changed,
        truncated_scan: truncatedScan,
        returned: items.length,
        has_more: hasMore,
        next_cursor: nextCursor,
        items,
      }),
      { headers: jsonHeaders },
    );
  }

  // Case B: Exhaustive chronological FTS5 enumeration with optional date/prefix filters
  // Every telling word must stand in the passage: with OR, as in the ranked search, "to" alone would count.
  const words = listingWords(rawQuery);
  const inside = words.filter((word) => UNSPACED.test(word));
  const indexed = words.filter((word) => !UNSPACED.test(word));
  // Only the passage counts, not the name of its file.
  const ftsQuery = indexed.length ? `content : (${indexed.map((word) => `"${word}"`).join(" AND ")})` : "";
  if (!words.length) {
    return new Response(
      JSON.stringify({
        mode: "enumerate",
        query: rawQuery,
        date_filter: dateFilter,
        dedupe,
        order,
        total: 0,
        total_raw: 0,
        no_words: true,
        truncated_scan: false,
        returned: 0,
        has_more: false,
        next_cursor: null,
        items: [],
      }),
      { headers: jsonHeaders },
    );
  }

  const where: string[] = [...(ftsQuery ? ["chunks MATCH ?"] : []), ...inside.map(() => "instr(chunks.content, ?) > 0")];
  const params: (string | number)[] = [...(ftsQuery ? [ftsQuery] : []), ...inside];
  const joinType = dateFilter ? "INNER JOIN" : "LEFT JOIN";
  if (dateFilter) {
    where.push("length(f.date) = 10");
    if (dateFilter.from) { where.push("f.date >= ?"); params.push(dateFilter.from); }
    if (dateFilter.to) { where.push("f.date <= ?"); params.push(dateFilter.to); }
  }

  const dir = order === "desc" ? "DESC" : "ASC";
  const MAX_SCAN = 5000;
  // Numeric chunk ordering directly in SQL prevents lexicographic truncation ("_chunk_5000" before "_chunk_999").
  const sql = `
    SELECT
      chunks.filename AS filename,
      chunks.chunk_id AS chunk_id,
      chunks.content AS content,
      f.date AS date,
      f.prefix AS prefix,
      f.session AS session,
      f.part AS part,
      CAST(substr(chunks.chunk_id, length(chunks.filename) + 8) AS INTEGER) AS chunk_idx
    FROM chunks
    ${joinType} files f ON f.filename = chunks.filename
    WHERE ${where.join(" AND ")}${scopeSqlFor("chunks")}${aliveSqlFor("chunks")} AND (f.total_chunks IS NULL OR CAST(substr(chunks.chunk_id, length(chunks.filename) + 8) AS INTEGER) < f.total_chunks)
    ORDER BY
      CASE WHEN f.date IS NULL OR f.date = '' THEN 1 ELSE 0 END ASC,
      f.date ${dir},
      COALESCE(f.session, 0) ${dir},
      COALESCE(f.prefix, '') ${dir},
      COALESCE(f.part, 0) ASC,
      chunks.filename ASC,
      CAST(substr(chunks.chunk_id, length(chunks.filename) + 8) AS INTEGER) ASC
    LIMIT ?
  `;

  const res = await env.FTS.prepare(sql).bind(...params, ...scope.params, MAX_SCAN + 1).all<RawMatchRow>();
  const allFetched = res.results ?? [];
  const truncatedScan = allFetched.length > MAX_SCAN;
  const rawRows = allFetched
    .slice(0, MAX_SCAN)
    .filter((r) => scope.visible(r.filename))
    .map((r) => {
      const idx = helpers.chunkIndexOf(r.chunk_id);
      const orderKey: EnumOrderKey = {
        d: r.date ?? "",
        s: r.session ?? 0,
        pr: r.prefix ?? "",
        pt: r.part ?? 0,
        f: r.filename,
        i: idx,
      };
      return { ...r, chunk_idx: idx, orderKey };
    })
    .sort((a, b) => compareOrderKeys(a.orderKey, b.orderKey, dirSign));
  const totalRaw = rawRows.length;

  interface EnumEntry {
    source: string;
    chunk_id: string;
    filename: string;
    chunk_index: number;
    date: string | null;
    session: number | null;
    orderKey: EnumOrderKey;
    match_count: number;
    files: string[];
    chunk_indices: number[];
    sampleContent: string;
  }

  let entries: EnumEntry[] = [];
  if (dedupe === "none") {
    entries = rawRows.map((r) => ({
      source: `${r.filename}#${r.chunk_idx}`,
      chunk_id: r.chunk_id,
      filename: r.filename,
      chunk_index: r.chunk_idx,
      date: r.date ?? null,
      session: r.session ?? null,
      orderKey: r.orderKey,
      match_count: 1,
      files: [r.filename],
      chunk_indices: [r.chunk_idx],
      sampleContent: r.content ?? "",
    }));
  } else {
    const byKey = new Map<string, EnumEntry>();
    for (const r of rawRows) {
      const key =
        dedupe === "session" && r.session && r.session > 0 && r.prefix
          ? `${r.prefix}#${r.session}`
          : r.filename;
      const existing = byKey.get(key);
      if (!existing) {
        const entry: EnumEntry = {
          source: `${r.filename}#${r.chunk_idx}`,
          chunk_id: r.chunk_id,
          filename: r.filename,
          chunk_index: r.chunk_idx,
          date: r.date ?? null,
          session: r.session ?? null,
          orderKey: r.orderKey,
          match_count: 1,
          files: [r.filename],
          chunk_indices: [r.chunk_idx],
          sampleContent: r.content ?? "",
        };
        byKey.set(key, entry);
        entries.push(entry);
      } else {
        existing.match_count += 1;
        if (!existing.files.includes(r.filename)) existing.files.push(r.filename);
        if (existing.chunk_indices.length < 10) existing.chunk_indices.push(r.chunk_idx);
      }
    }
  }

  const total = entries.length;
  const { page, hasMore, next: nextCursor, shown, changed } = paged(entries, (entry) => entry.match_count);

  const items = page.map((e) => ({
    source: e.source,
    chunk_id: e.chunk_id,
    filename: e.filename,
    chunk_index: e.chunk_index,
    date: e.date,
    session: e.session,
    match_count: e.match_count,
    files: e.files,
    chunk_indices: e.chunk_indices,
    snippet: compactSnippet(e.sampleContent, rawQuery, snippetChars),
  }));

  return new Response(
    JSON.stringify({
      mode: "enumerate",
      query: rawQuery,
      date_filter: dateFilter,
      dedupe,
      order,
      total,
      total_raw: totalRaw,
      undated_files: await undated(),
      shown,
        changed,
      words,
      truncated_scan: truncatedScan,
      returned: items.length,
      has_more: hasMore,
      next_cursor: nextCursor,
      items,
    }),
    { headers: jsonHeaders },
  );
}

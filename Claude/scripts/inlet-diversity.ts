// Diversifies and merges retrieved excerpts.
// Single chunks match the archive's 1000-character chunk size; merged excerpts fit two
// overlapping 1000-character chunks (150-character overlap -> 1850) without clipping either.
export const SINGLE_MAX_CHARS = 1000;
export const MERGED_MAX_CHARS = 1850;
const MIN_NEIGHBOUR_CHARS = 80;

export type DiversityHit = {
  filename: string;
  chunkIndex: number;
  content: string;
  score?: number | null;
  sources?: string[];
  chunkIndexes?: number[];
  deliveredChunkIndexes?: number[];
};
type Options<T> = { enabled?: boolean; relevance?: (hit: T) => number };
type MergeOptions<T> = Options<T> & { maxChars?: number };

export function pickDiverseHits<T extends DiversityHit>(
  hits: T[], options: Options<T> & { limit?: number; lambda?: number } = {},
): T[] {
  if (options.enabled === false) return hits;
  const limit = options.limit ?? 5;
  if (!hits.length || limit <= 0) return [];
  const score = options.relevance ?? ((hit: T) => hit.score ?? 0);
  const scores = hits.map(score);
  const low = Math.min(...scores), high = Math.max(...scores);
  const relevance = scores.map((value) => high === low ? 1 : (value - low) / (high - low));
  // Three-word shingles detect shared sentences without penalising a shared subject.
  const shingles = hits.map((hit) => {
    const words = hit.content.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const size = Math.min(3, words.length);
    const result = new Set<string>();
    if (size) for (let i = 0; i <= words.length - size; i++) result.add(words.slice(i, i + size).join(" "));
    return result;
  });
  const similarity = (a: number, b: number): number => {
    if (hits[a].filename === hits[b].filename && Math.abs(hits[a].chunkIndex - hits[b].chunkIndex) === 1) return 1;
    let shared = 0;
    for (const word of shingles[a]) if (shingles[b].has(word)) shared++;
    const union = shingles[a].size + shingles[b].size - shared;
    return union ? shared / union : 0;
  };
  const picked = [0];
  const remaining = new Set(hits.map((_, i) => i).slice(1));
  while (picked.length < limit && remaining.size) {
    let best = -1, bestValue = -Infinity;
    for (const i of remaining) {
      const closest = Math.max(...picked.map((j) => similarity(i, j)));
      const value = relevance[i] - (options.lambda ?? 0.5) * closest;
      if (value > bestValue) { best = i; bestValue = value; }
    }
    picked.push(best);
    remaining.delete(best);
  }
  return picked.map((i) => hits[i]);
}

function trimSurrogates(text: string, start: number, end: number): { start: number; end: number } {
  let s = start, e = end;
  if (s > 0 && s < e) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) s++;
  }
  if (e < text.length && s < e) {
    const code = text.charCodeAt(e - 1);
    if (code >= 0xd800 && code <= 0xdbff) e--;
  }
  return { start: s, end: e };
}

export function sliceSafe(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  const { start, end } = trimSurrogates(text, 0, maxChars);
  return text.slice(start, end);
}

export function mergeAdjacentHits<T extends DiversityHit>(hits: T[], options: MergeOptions<T> = {}): T[] {
  if (options.enabled === false) return hits;
  const score = options.relevance ?? ((hit: T) => hit.score ?? 0);
  const maxChars = typeof options.maxChars === "number" && Number.isFinite(options.maxChars) && options.maxChars > 0
    ? Math.floor(options.maxChars) : MERGED_MAX_CHARS;
  const files = new Map<string, T[]>();
  for (const hit of hits) {
    const list = files.get(hit.filename) ?? [];
    list.push(hit);
    files.set(hit.filename, list);
  }
  const position = new Map(hits.map((hit, i) => [hit, i]));
  const isScored = (hit: T): boolean => typeof hit.score === "number" && Number.isFinite(hit.score);
  const anchorRank = (hit: T): number => {
    const value = options.relevance ? options.relevance(hit) : (isScored(hit) ? hit.score! : -Infinity);
    return Number.isFinite(value) ? value : -Infinity;
  };
  const anchorCompare = (a: T, b: T): number => {
    const ra = anchorRank(a), rb = anchorRank(b);
    if (ra !== rb) return ra - rb;
    if (isScored(a) !== isScored(b)) return isScored(a) ? 1 : -1;
    return position.get(b)! - position.get(a)!;
  };
  const result: { hit: T; position: number }[] = [];
  const mergeGroup = (group: T[]): void => {
    if (group.length === 1) {
      result.push({ hit: group[0], position: position.get(group[0])! });
      return;
    }
    let content = group[0].content;
    const spans: { start: number; end: number }[] = [{ start: 0, end: content.length }];
    for (let i = 1; i < group.length; i++) {
      const next = group[i].content;
      let overlap = Math.min(content.length, next.length);
      while (overlap >= 20 && !content.endsWith(next.slice(0, overlap))) overlap--;
      if (overlap >= 20) {
        const start = content.length - overlap;
        content += next.slice(overlap);
        spans.push({ start, end: content.length });
      } else {
        content += "\n\n";
        const start = content.length;
        content += next;
        spans.push({ start, end: content.length });
      }
    }
    let bestIdx = 0;
    for (let i = 1; i < group.length; i++) {
      if (anchorCompare(group[i], group[bestIdx]) > 0) bestIdx = i;
    }
    const best = group[bestIdx];
    const { start: bestStart, end: bestEnd } = spans[bestIdx];
    const bestLen = bestEnd - bestStart;
    // Budget around the highest-ranked hit so a preceding neighbour can never push it out.
    let winStart: number, winEnd: number;
    if (bestLen >= maxChars) {
      winStart = bestStart;
      winEnd = bestStart + maxChars;
    } else {
      const slack = maxChars - bestLen;
      const beforeAvail = bestStart;
      const afterAvail = content.length - bestEnd;
      let left: number, right: number;
      if (beforeAvail > 0 && afterAvail > 0 && bestIdx > 0 && bestIdx + 1 < group.length && slack < 2 * MIN_NEIGHBOUR_CHARS) {
        const preferLeft = anchorCompare(group[bestIdx - 1], group[bestIdx + 1]) > 0;
        if (preferLeft) {
          left = Math.min(beforeAvail, slack);
          right = Math.min(afterAvail, slack - left);
        } else {
          right = Math.min(afterAvail, slack);
          left = Math.min(beforeAvail, slack - right);
        }
      } else {
        left = Math.min(beforeAvail, Math.floor(slack / 2));
        right = Math.min(afterAvail, slack - left);
        left = Math.min(beforeAvail, slack - right);
      }
      winStart = bestStart - left;
      winEnd = bestEnd + right;
    }
    // Include a neighbour only when its own non-overlapping text is genuinely shown;
    // chunks outside the window stay unmerged so they are neither lost nor marked delivered.
    let firstInc = bestIdx;
    for (let i = bestIdx - 1; i >= 0; i--) {
      const ownStart = spans[i].start;
      let ownEnd = spans[i].end;
      for (let j = i + 1; j <= bestIdx; j++) ownEnd = Math.min(ownEnd, spans[j].start);
      const ownText = content.slice(ownStart, ownEnd).trim();
      if (!ownText.length) {
        if (winStart <= spans[i].start && winEnd >= spans[i].end) firstInc = i;
        else break;
        continue;
      }
      const shownStart = Math.max(winStart, ownStart);
      if (shownStart >= ownEnd) break;
      const shownOwn = content.slice(shownStart, ownEnd).trim().length;
      if (winStart <= ownStart || shownOwn >= Math.min(MIN_NEIGHBOUR_CHARS, ownText.length)) firstInc = i;
      else break;
    }
    let lastInc = bestIdx;
    for (let i = bestIdx + 1; i < group.length; i++) {
      let ownStart = spans[i].start;
      for (let j = bestIdx; j < i; j++) ownStart = Math.max(ownStart, spans[j].end);
      const ownEnd = spans[i].end;
      const ownText = content.slice(ownStart, ownEnd).trim();
      if (!ownText.length) {
        if (winStart <= spans[i].start && winEnd >= spans[i].end) lastInc = i;
        else break;
        continue;
      }
      const shownEnd = Math.min(winEnd, ownEnd);
      if (shownEnd <= ownStart) break;
      const shownOwn = content.slice(ownStart, shownEnd).trim().length;
      if (winEnd >= ownEnd || shownOwn >= Math.min(MIN_NEIGHBOUR_CHARS, ownText.length)) lastInc = i;
      else break;
    }
    const visible = group.slice(firstInc, lastInc + 1);
    if (visible.length === 1) {
      result.push({ hit: best, position: position.get(best)! });
    } else {
      const clampedStart = Math.max(winStart, spans[firstInc].start);
      const clampedEnd = Math.min(winEnd, spans[lastInc].end);
      const { start: sliceStart, end: sliceEnd } = trimSurrogates(content, clampedStart, clampedEnd);
      // Only mark a neighbour delivered if its full text sat inside the visible window;
      // a clipped neighbour in a long chain still provides transition context without being suppressed later.
      const deliveredChunkIndexes: number[] = [];
      for (let i = firstInc; i <= lastInc; i++) {
        if (i === bestIdx || (sliceStart <= spans[i].start && sliceEnd >= spans[i].end)) {
          deliveredChunkIndexes.push(group[i].chunkIndex);
        }
      }
      result.push({
        hit: {
          ...best,
          chunkIndex: visible[0].chunkIndex,
          chunkIndexes: visible.map((hit) => hit.chunkIndex),
          deliveredChunkIndexes,
          content: content.slice(sliceStart, sliceEnd),
          sources: [...new Set([...(best.sources ?? []), ...visible.flatMap((hit) => hit.sources ?? [])])],
        },
        position: Math.min(...visible.map((hit) => position.get(hit)!)),
      });
    }
    if (firstInc > 0) mergeGroup(group.slice(0, firstInc));
    if (lastInc + 1 < group.length) mergeGroup(group.slice(lastInc + 1));
  };
  for (const file of files.values()) {
    const ordered = [...file].sort((a, b) => a.chunkIndex - b.chunkIndex);
    for (let start = 0; start < ordered.length;) {
      let end = start + 1;
      while (end < ordered.length && ordered[end].chunkIndex === ordered[end - 1].chunkIndex + 1) end++;
      mergeGroup(ordered.slice(start, end));
      start = end;
    }
  }
  return result.sort((a, b) => score(b.hit) - score(a.hit) || a.position - b.position).map((entry) => entry.hit);
}

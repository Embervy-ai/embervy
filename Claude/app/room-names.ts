// Shared display boundary for room speakers and labels.
export function cleanRoomLabel(value: unknown, limit = 40, fallback = "?"): string {
  const raw = typeof value === "string" ? value : "";
  // Unicode mode removes lone surrogates without touching valid character pairs.
  const clean = [...raw.replace(/[\/<>\[\]\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u206f\u200e\u200f\u061c\u2028\u2029\u200b\u2060\ufeff\ud800-\udfff\u3164\u115f\u1160\uffa0\u{e0000}-\u{e007f}]/gu, "").trim()].slice(0, limit).join("");
  return /[\p{L}\p{N}\p{P}\p{S}]/u.test(clean) ? clean : fallback;
}

export function cleanRoomName(name: unknown): string {
  // Keep the configured-name alphabet and UTF-16 limit used by existing consumers.
  return (typeof name === "string" ? name : "").replace(/[^\p{L}\p{N} _-]/gu, "").trim().slice(0, 40) || "Room";
}

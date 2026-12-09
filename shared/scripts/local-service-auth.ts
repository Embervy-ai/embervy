import { createHash, timingSafeEqual, randomBytes } from "node:crypto";

export function bearerMatches(header: string | null, token: string): boolean {
  const digest = (text: string) => createHash("sha256").update(text).digest();
  return timingSafeEqual(digest(header ?? ""), digest(`Bearer ${token}`));
}
export function adapterToken(previous?: string): string {
  return previous && /^[a-f0-9]{64}$/.test(previous) ? previous : randomBytes(32).toString("hex");
}

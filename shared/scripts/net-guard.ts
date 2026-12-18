// Network address guard and pinned request builder shared by Brain web tools
// and calendar fetchers.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

const USER_AGENT = "Mozilla/5.0 (compatible; brain-web-fetch/1.0)";

function ipv4Bytes(ip: string): number[] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const bytes = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ? bytes : null;
}

function ipv6Bytes(input: string): number[] | null {
  let s = input.toLowerCase().replace(/%.*$/, "");
  let v4: number[] | null = null;
  const dotted = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted) {
    v4 = ipv4Bytes(dotted[2]);
    if (!v4) return null;
    s = `${dotted[1]}0:0`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groupsOf = (part: string) => (part === "" ? [] : part.split(":"));
  const head = groupsOf(halves[0]);
  const tail = halves.length === 2 ? groupsOf(halves[1]) : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  const bytes: number[] = [];
  for (const group of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    const n = Number.parseInt(group, 16);
    bytes.push(n >> 8, n & 0xff);
  }
  if (v4) bytes.splice(12, 4, ...v4);
  return bytes;
}

function blockedV4(b: number[]): string | null {
  const [a, b1, c] = b;
  if (a === 0) return "this-network";
  if (a === 10) return "private";
  if (a === 100 && (b1 & 0xc0) === 64) return "carrier-grade NAT";
  if (a === 127) return "loopback";
  if (a === 169 && b1 === 254) return "link-local / cloud metadata";
  if (a === 172 && (b1 & 0xf0) === 16) return "private";
  if (a === 192 && b1 === 0 && c === 0) return "IETF protocol assignments";
  if (a === 192 && b1 === 0 && c === 2) return "documentation";
  if (a === 192 && b1 === 168) return "private";
  if (a === 198 && (b1 & 0xfe) === 18) return "benchmarking";
  if (a === 198 && b1 === 51 && c === 100) return "documentation";
  if (a === 203 && b1 === 0 && c === 113) return "documentation";
  if (a >= 240) return "reserved";
  if (a >= 224) return "multicast";
  return null;
}

function blockedV6(b: number[]): string | null {
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 16)) return "unspecified";
  if (zero(0, 15) && b[15] === 1) return "loopback";
  if (zero(0, 10) && b[10] === 0xff && b[11] === 0xff) return blockedV4(b.slice(12));
  if (zero(0, 12)) return "IPv4-compatible (deprecated)";
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) {
    if (zero(4, 12)) { const inner = blockedV4(b.slice(12)); return inner ? `NAT64 of a ${inner} address` : null; }
    return "local-use NAT64";
  }
  if (b[0] === 0x01 && b[1] === 0x00 && zero(2, 8)) return "discard-only";
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x00 && b[3] === 0x00) return "Teredo";
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return "documentation";
  if (b[0] === 0x20 && b[1] === 0x02) { const inner = blockedV4(b.slice(2, 6)); if (inner) return `6to4 of a ${inner} address`; }
  if ((b[0] & 0xfe) === 0xfc) return "unique-local (private)";
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return "link-local";
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0xc0) return "site-local";
  if (b[0] === 0xff) return "multicast";
  return null;
}

/** Why an address must not be contacted, or null for a public one. */
export function blockedAddressReason(ip: string): string | null {
  const bare = ip.replace(/^\[|\]$/g, "");
  const kind = isIP(bare.replace(/%.*$/, ""));
  if (kind === 4) { const b = ipv4Bytes(bare); return b ? blockedV4(b) : "unparsable address"; }
  if (kind === 6) { const b = ipv6Bytes(bare); return b ? blockedV6(b) : "unparsable address"; }
  return "not an IP address";
}

/** Names that point into the local network without asking DNS. */
export function hostnameProblem(host: string): string | null {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (!name) return "empty host name";
  if (name === "localhost" || name.endsWith(".localhost")) return "localhost";
  if (!name.includes(".")) return "single-label host names resolve inside the local network";
  if (/\.(local|internal|home\.arpa)$/.test(name)) return "local-network name";
  return null;
}

export interface GuardDeps {
  resolve?: (host: string) => Promise<string[]>;
  /** the address policy (default blockedAddressReason); tests widen it for their fake servers */
  blocked?: (ip: string) => string | null;
}

async function systemResolve(host: string): Promise<string[]> {
  const records = await dnsLookup(host, { all: true, verbatim: true });
  return records.map((record) => record.address);
}

export type TargetCheck = { ok: true; address: string; addresses: string[] } | { ok: false; reason: string };

/** Scheme, credentials, name, then every address DNS gives: one bad address refuses the URL. */
export async function checkTarget(url: URL, deps: GuardDeps = {}): Promise<TargetCheck> {
  if (url.protocol !== "http:" && url.protocol !== "https:") return { ok: false, reason: `scheme ${url.protocol} is not allowed (http and https only)` };
  if (url.username || url.password) return { ok: false, reason: "credentials in the URL are not allowed" };
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  const blocked = deps.blocked ?? blockedAddressReason;
  if (isIP(host)) {
    const reason = blocked(host);
    return reason ? { ok: false, reason: `${host} is a ${reason} address` } : { ok: true, address: host, addresses: [host] };
  }
  const nameProblem = hostnameProblem(host);
  if (nameProblem) return { ok: false, reason: `${host}: ${nameProblem}` };
  let addresses: string[];
  try {
    addresses = await (deps.resolve ?? systemResolve)(host);
  } catch (error: any) {
    return { ok: false, reason: `DNS lookup failed for ${host} (${error?.code ?? error?.message ?? error})` };
  }
  if (!addresses.length) return { ok: false, reason: `DNS lookup gave no address for ${host}` };
  for (const address of addresses) {
    const reason = blocked(address);
    if (reason) return { ok: false, reason: `${host} resolves to a ${reason} address` };
  }
  return { ok: true, address: addresses[0], addresses };
}

/** The request for one hop, pinned to the checked address: the connection
 * goes to that IP, Host header and TLS name stay the host name (certificate
 * checked against it). No second DNS lookup between check and connect. */
export function pinnedRequest(url: URL, address: string): { target: string; headers: Record<string, string>; tls?: { serverName: string } } {
  const target = new URL(url.href);
  target.hostname = isIP(address) === 6 ? `[${address}]` : address;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  return {
    target: target.href,
    headers: {
      Host: url.host,
      "User-Agent": USER_AGENT,
      Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8,*/*;q=0.5",
    },
    ...(url.protocol === "https:" && !isIP(host) ? { tls: { serverName: host.replace(/\.$/, "") } } : {}),
  };
}

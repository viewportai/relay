import { createHash, timingSafeEqual } from "node:crypto";
import net from "node:net";
import { RelayError } from "./errors.js";

/** `::ffff:1.2.3.4` becomes `1.2.3.4`. */
export function normalizeIp(value: string): string {
  const trimmed = value.trim();
  return trimmed.toLowerCase().startsWith("::ffff:") && net.isIPv4(trimmed.slice(7)) ? trimmed.slice(7) : trimmed;
}

export function isLoopbackIp(ip: string): boolean {
  const n = normalizeIp(ip);
  if (net.isIPv4(n)) return n.startsWith("127.");
  return n === "::1";
}

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  return h === "localhost" || isLoopbackIp(h);
}

/** True for an `Origin` header naming a loopback host. `null`, anything unparsable or any other host is false. */
export function isLoopbackOrigin(origin: string): boolean {
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

/**
 * The key per-IP limits and backoff count under: the IPv4 address, or the /64 of an IPv6 address. One IPv6 holder
 * usually gets a whole /64, so keying by the full address would let it pick a fresh bucket per connection.
 */
export function limitKey(ip: string): string {
  const n = normalizeIp(ip).split("%")[0]!.toLowerCase();
  if (!net.isIPv6(n)) return n;
  const hextets = (part: string): string[] => {
    if (part === "") return [];
    const groups = part.split(":");
    const last = groups.at(-1)!;
    if (net.isIPv4(last)) {
      const [a, b, c, d] = last.split(".").map(Number) as [number, number, number, number];
      groups.splice(-1, 1, ((a << 8) | b).toString(16), ((c << 8) | d).toString(16));
    }
    return groups;
  };
  const [head = "", tail] = n.split("::");
  const left = hextets(head);
  const right = tail === undefined ? [] : hextets(tail);
  const full = [...left, ...Array(8 - left.length - right.length).fill("0"), ...right];
  return `${full
    .slice(0, 4)
    .map((g) => Number.parseInt(g, 16).toString(16))
    .join(":")}::/64`;
}

/** A matcher for trusted proxy addresses and CIDRs. Invalid entries are a config error, never skipped. */
export function trustedProxyMatcher(entries: readonly string[]): (ip: string) => boolean {
  const list = new net.BlockList();
  for (const raw of entries) {
    const entry = raw.trim();
    const [addr = "", prefix] = entry.split("/");
    const ip = normalizeIp(addr);
    const family = net.isIP(ip);
    if (family === 0) {
      throw new RelayError("relay.invalid_config", `Trusted proxy "${raw}" is not an IP address or CIDR.`);
    }
    const type = family === 4 ? "ipv4" : "ipv6";
    if (prefix === undefined) {
      list.addAddress(ip, type);
      continue;
    }
    const bits = Number(prefix);
    if (!/^\d+$/.test(prefix) || bits > (family === 4 ? 32 : 128)) {
      throw new RelayError("relay.invalid_config", `Trusted proxy "${raw}" has an invalid prefix length.`);
    }
    list.addSubnet(ip, bits, type);
  }
  return (ip: string) => {
    const n = normalizeIp(ip);
    const family = net.isIP(n);
    return family !== 0 && list.check(n, family === 4 ? "ipv4" : "ipv6");
  };
}

/** An `X-Forwarded-For` hop without the port and brackets some proxies add: `[2001:db8::1]:443`, `203.0.113.9:80`. */
export function hopAddress(hop: string): string {
  const h = hop.trim();
  const bracketed = /^\[([^\]]*)\](?::\d+)?$/.exec(h);
  if (bracketed) return normalizeIp(bracketed[1]!);
  const v4Port = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(h);
  return normalizeIp(v4Port ? v4Port[1]! : h);
}

/**
 * The client IP. `X-Forwarded-For` is honoured only when the socket peer is a trusted proxy, and then walked from
 * the right: the first hop that is not itself a trusted proxy is the client. Taking the leftmost entry instead
 * would let a client pick its own IP, and with it its rate limit bucket. Only `X-Forwarded-For` is read; `Forwarded`
 * and `X-Real-IP` are not.
 */
export function resolveClientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  isTrusted: (ip: string) => boolean,
): string {
  const remote = normalizeIp(remoteAddress ?? "unknown");
  if (!isTrusted(remote) || forwardedFor === undefined) return remote;
  const hops = (Array.isArray(forwardedFor) ? forwardedFor.join(",") : forwardedFor)
    .split(",")
    .map((hop) => hopAddress(hop))
    .filter((hop) => hop.length > 0);
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i]!;
    if (net.isIP(hop) === 0) return remote;
    if (!isTrusted(hop)) return hop;
  }
  return hops[0] ?? remote;
}

export const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/**
 * True when `value` matches any of `digests` (SHA-256 of the secrets). Comparing fixed-length digests with
 * `timingSafeEqual` and visiting every entry keeps the time independent of the secret and of which entry matched.
 */
export function matchesDigest(value: string, digests: readonly Buffer[]): boolean {
  return digestIndex(value, digests) >= 0;
}

/** The index of the first of `digests` that `value` matches, or -1; visits every entry, as `matchesDigest`. */
export function digestIndex(value: string, digests: readonly Buffer[]): number {
  const candidate = sha256(value);
  let found = -1;
  digests.forEach((digest, i) => {
    if (timingSafeEqual(candidate, digest) && found < 0) found = i;
  });
  return found;
}

/** RFC 7230 `token` characters (tchar), so a token fits in `Sec-WebSocket-Protocol` (wire 6.1). */
export const isTokenChars = (value: string): boolean => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(value);

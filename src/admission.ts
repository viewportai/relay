import { RelayError } from "./errors.js";
import { digestIndex, isLoopbackIp, isLoopbackOrigin, isTokenChars, matchesDigest, sha256 } from "./security.js";

export type Role = "daemon" | "viewer";

export interface AdmissionRequest {
  role: Role;
  /** The relay token from `Authorization: Bearer` or `Sec-WebSocket-Protocol: viewport.relay.v1, auth.<token>`. */
  token: string | undefined;
  /** Viewer sockets: the requested hub id (well formed). */
  hub?: string;
  /** Client IP (trusted proxies applied). */
  ip: string;
  /**
   * The upgrade carried `X-Forwarded-For`, `Forwarded` or `X-Real-IP`: a proxy may sit in front, so `ip` can be the
   * proxy's.
   */
  forwarded?: boolean;
  /** The upgrade's `Origin` header, when it carried one (browsers always send it). */
  origin?: string;
  /**
   * Aborted when the relay closes or when admission has taken `registerTimeoutMs`: a slow admission can stop early.
   * Past that deadline the relay refuses the socket with 1011 whatever admission later returns.
   */
  signal?: AbortSignal;
}

export type AdmissionResult =
  /**
   * `principal` names who was admitted. The relay keys the admitted upgrade budget by (IP, principal), so return
   * one per credential you verified; leave it out when you verified none (every upgrade from that IP then shares
   * one budget). Never derive it from an unverified token: a client picks those freely.
   */
  { ok: true; principal?: string } | { ok: false; code: "relay.unauthorized" | "relay.forbidden" };

/** Decides whether a socket may use the relay at all. It never grants access to a daemon (wire 6.3). */
export type Admission = (request: AdmissionRequest) => Promise<AdmissionResult>;

const OPEN = Symbol.for("viewport.relay.openAdmission");
const MIN_TOKEN_CHARS = 16;
/**
 * Tokens this repo's examples, and the daemon repo's docs and examples, once hardcoded. Anything published gets
 * copied into real configs, so they are refused by name. The relay's examples now generate their tokens per run.
 */
const PUBLISHED_EXAMPLE_TOKENS: ReadonlySet<string> = new Set([
  "example-token-0123456789abcdef",
  "admin-token-0123456789abcdef",
  "daemon-token-0123456789abcdef",
  "viewer-token-0123456789abcdef",
  "not-a-token-0123456789abcdef",
  "relay-token-0123456789abcdef",
  "real-relay-token-0123456789",
  "local-token-0123456789abcdef",
]);
const HEX = "0123456789abcdef";
/** Hex characters in a row, ascending or descending, at least this many and half the token, make it too regular. */
const MIN_HEX_RUN = 10;

export interface TokenAdmissionOptions {
  /** Admits both roles. Defaults to `VIEWPORT_RELAY_TOKEN` when no option is given. */
  token?: string;
  daemons?: readonly string[];
  viewers?: readonly string[];
}

/**
 * True for a token too regular to be random: fewer distinct characters than min(8, length / 4), characters that
 * step by a constant (`abcd...`, `zyxw...`; `aaaa...` and `abab...` fall to the first rule), or a run of consecutive
 * hex digits (`0123456789abcdef`, `fedcba98...`, either case) of at least 10 characters that is half the token or
 * more. A random token passes with overwhelming odds: a 16-character hex token has fewer than 4 distinct characters
 * with probability under 1e-9, a 32-character one fewer than 8 with probability under 1e-9, and a 16-character one
 * holds a 10-character hex run with probability under 1e-9.
 */
export function lowEntropyToken(token: string): boolean {
  if (new Set(token).size < Math.min(8, Math.floor(token.length / 4))) return true;
  if (longestHexRun(token) >= Math.max(MIN_HEX_RUN, Math.ceil(token.length / 2))) return true;
  const step = token.charCodeAt(1) - token.charCodeAt(0);
  for (let i = 2; i < token.length; i++) if (token.charCodeAt(i) - token.charCodeAt(i - 1) !== step) return false;
  return true;
}

/** The longest run of characters that step through `0123456789abcdef` by +1 or by -1 (case-insensitive). */
function longestHexRun(token: string): number {
  let longest = 1;
  let run = 1;
  let step = 0;
  for (let i = 1; i < token.length; i++) {
    const a = HEX.indexOf(token[i - 1]!.toLowerCase());
    const b = HEX.indexOf(token[i]!.toLowerCase());
    const d = a >= 0 && b >= 0 ? b - a : 0;
    if ((d === 1 || d === -1) && (run === 1 || d === step)) run++;
    else run = d === 1 || d === -1 ? 2 : 1;
    step = d;
    longest = Math.max(longest, run);
  }
  return longest;
}

/**
 * Throws unless `token` is RFC 7230 token characters, long enough, not visibly low-entropy (`lowEntropyToken`) and
 * not one of the tokens the examples once published.
 * `where` names its source in the message.
 */
export function checkToken(token: string, where: string): void {
  if (!isTokenChars(token)) {
    throw new RelayError("relay.invalid_config", `${where}: tokens must be RFC 7230 token characters.`);
  }
  if (token.length < MIN_TOKEN_CHARS) {
    throw new RelayError(
      "relay.invalid_config",
      `${where}: tokens must be at least ${MIN_TOKEN_CHARS} characters (try \`openssl rand -hex 32\`).`,
    );
  }
  if (PUBLISHED_EXAMPLE_TOKENS.has(token)) {
    throw new RelayError(
      "relay.invalid_config",
      `${where}: this token was published in the relay's examples; generate your own with \`openssl rand -hex 32\`.`,
    );
  }
  if (lowEntropyToken(token)) {
    throw new RelayError(
      "relay.invalid_config",
      `${where}: this token is too regular to be random (too few distinct characters, or a sequence); generate one with \`openssl rand -hex 32\`.`,
    );
  }
}

/**
 * Token lists, compared in constant time over SHA-256 digests. Missing or unknown token: unauthorized. The principal
 * names the role and the token's place in that role's list (`daemon-token:0`, `viewer-token:1`), never the token.
 */
export function tokenAdmission(options: TokenAdmissionOptions = {}): Admission {
  const noneGiven = options.token === undefined && options.daemons === undefined && options.viewers === undefined;
  const both = noneGiven ? process.env.VIEWPORT_RELAY_TOKEN || undefined : options.token;
  const daemons = [...(both === undefined ? [] : [both]), ...(options.daemons ?? [])];
  const viewers = [...(both === undefined ? [] : [both]), ...(options.viewers ?? [])];
  if (daemons.length === 0 && viewers.length === 0) {
    throw new RelayError(
      "relay.invalid_config",
      "No relay token. Set VIEWPORT_RELAY_TOKEN, pass tokenAdmission({ token }), or use openAdmission() on loopback.",
    );
  }
  if (both !== undefined) checkToken(both, noneGiven ? "VIEWPORT_RELAY_TOKEN" : "token");
  for (const t of options.daemons ?? []) checkToken(t, "daemon token");
  for (const t of options.viewers ?? []) checkToken(t, "viewer token");
  const digests = { daemon: daemons.map(sha256), viewer: viewers.map(sha256) };
  return async ({ role, token }) => {
    if (token === undefined || !isTokenChars(token)) return { ok: false, code: "relay.unauthorized" };
    const forRole = digestIndex(token, digests[role]);
    const forOther = matchesDigest(token, digests[role === "daemon" ? "viewer" : "daemon"]);
    if (forRole >= 0) return { ok: true, principal: `${role}-token:${forRole}` };
    return { ok: false, code: forOther ? "relay.forbidden" : "relay.unauthorized" };
  };
}

/**
 * Admits anyone from a loopback address, as principal `open`: the token is ignored, so every upgrade from loopback
 * shares one admitted budget. For tests and local development; the relay refuses it off loopback.
 * Refused (`relay.forbidden`): requests carrying `X-Forwarded-For`, `Forwarded` or `X-Real-IP` (behind a reverse
 * proxy on the same host every request comes from loopback; put a proxied relay behind `tokenAdmission()`), and
 * requests carrying a non-loopback `Origin`, including `null` (a web page the user visits must not reach it).
 */
export function openAdmission(): Admission {
  const admission: Admission = async ({ ip, forwarded, origin }) =>
    isLoopbackIp(ip) && !forwarded && (origin === undefined || isLoopbackOrigin(origin))
      ? { ok: true, principal: "open" }
      : { ok: false, code: "relay.forbidden" };
  Object.defineProperty(admission, OPEN, { value: true });
  return admission;
}

export const isOpenAdmission = (admission: Admission): boolean =>
  (admission as unknown as Record<symbol, unknown>)[OPEN] === true;

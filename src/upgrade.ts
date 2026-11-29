import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import type { Admission, AdmissionResult, Role } from "./admission.js";
import { CLOSE, CLOSE_REASON } from "./errors.js";
import { requestPath } from "./http.js";
import type { FixedWindowRateLimiter, RecentTokens, RelayLimits } from "./limits.js";
import { HUB_ID } from "./register.js";
import { isTokenChars, limitKey, resolveClientIp, sha256 } from "./security.js";

export const SUBPROTOCOL = "viewport.relay.v1";
/** `retry_after_ms` sent when a connection cap (not the upgrade rate) refuses a socket. */
const CAP_RETRY_AFTER_MS = 5_000;
/** A rejected socket gets this long to read its close frame before it is destroyed. */
const REJECT_GRACE_MS = 2_000;

/**
 * The token from `Authorization: Bearer <token>` or `Sec-WebSocket-Protocol: viewport.relay.v1, auth.<token>`
 * (wire 6.1). Anything ambiguous (two `auth.` entries, `auth.` without `viewport.relay.v1`, a non-bearer
 * Authorization header, two forms that disagree) is refused rather than guessed at.
 */
export function parseUpgradeAuth(
  authorization: string | undefined,
  protocol: string | undefined,
): { ok: true; token: string | undefined } | { ok: false } {
  let fromHeader: string | undefined;
  if (authorization !== undefined) {
    const match = /^Bearer (\S+)$/i.exec(authorization.trim());
    if (!match?.[1] || !isTokenChars(match[1])) return { ok: false };
    fromHeader = match[1];
  }
  let fromProtocol: string | undefined;
  if (protocol !== undefined) {
    const entries = protocol
      .split(",")
      .map((e) => e.trim())
      .filter((e) => e.length > 0);
    const auths = entries.filter((e) => e.startsWith("auth."));
    if (auths.length > 1) return { ok: false };
    if (auths.length === 1) {
      const token = auths[0]!.slice("auth.".length);
      if (!entries.includes(SUBPROTOCOL) || !token || !isTokenChars(token)) return { ok: false };
      fromProtocol = token;
    }
  }
  if (fromHeader !== undefined && fromProtocol !== undefined && fromHeader !== fromProtocol) return { ok: false };
  return { ok: true, token: fromHeader ?? fromProtocol };
}

interface UpgradeHost {
  limits: RelayLimits;
  admission: Admission;
  isTrustedProxy: (ip: string) => boolean;
  /** Upgrades that passed admission, per IP key. */
  limiter: FixedWindowRateLimiter;
  /**
   * Upgrades refused before or by admission, per IP key, kept apart from `limiter` so a flood without a valid token
   * never spends the budget of token holders on the same IP. Upgrades with no token and upgrades with a token are
   * counted apart too: a tokenless flood cannot slow a token holder, and a guessing run cannot slow anyone already
   * admitted from that IP (`recentTokens`).
   */
  failed: { anonymous: FixedWindowRateLimiter; token: FixedWindowRateLimiter };
  /** Tokens admitted recently per IP key: they still reach admission while that IP's failed budget is spent. */
  recentTokens: RecentTokens;
  now(): number;
  wss: Record<Role, WebSocketServer>;
  /** False while the relay has no public origin (no public_url and not listening): daemons are refused. */
  originKnown(): boolean;
  /** Live sockets plus other upgrades still in flight (not yet accepted or refused). */
  connectionCount(): number;
  /** True while the relay is over its relay-wide buffer budget: new sockets are refused (4008). */
  overMemory?(): boolean;
  /** This upgrade was refused: it no longer counts as in flight. */
  refused?(): void;
  ipCount(ip: string): number;
  hubViewerCount(hub: string): number;
  count(metric: string, labels?: Record<string, string>): void;
  /** Milliseconds a viewer from this IP must still wait to attach to this hub after cuts (slow consumer), or 0. */
  backoff(ip: string, hub: string): number;
  warn(message: string, fields: Record<string, unknown>): void;
  /** A warning any peer can trigger repeatedly: rate-limited per IP key (one line per window, with a count). */
  limitedWarn(message: string, ip: string, fields: Record<string, unknown>): void;
  /** Aborted when the relay closes; handed to admission (with the admission deadline). */
  signal?: AbortSignal;
  accept(role: Role, ws: WebSocket, context: { ip: string; hub?: string; principal?: string }): void;
}

class AdmissionTimeout extends Error {
  constructor() {
    super("admission did not answer within registerTimeoutMs");
  }
}

/** Proxy headers from a peer that is not a trusted proxy are warned about once per process. */
let warnedUntrustedProxy = false;

function rejectHttp(socket: Duplex, status: string, headers: string[] = []): void {
  if (socket.writable) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n${headers.join("")}\r\n`);
  socket.destroy();
}

/**
 * Complete the upgrade only to close it with a wire close code: browsers cannot read an HTTP status, so a 4001 or
 * 4008 is the only refusal they can see (wire 6.4). `relay.rate_limited` is preceded by its status frame (wire 6.2).
 */
function rejectWithClose(
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  code: number,
  retryAfterMs?: number,
): void {
  if (socket.destroyed) return;
  wss.handleUpgrade(req, socket, head, (ws) => {
    // The peer may still send anything (an unmasked or oversized frame): ws then emits 'error', and an unhandled
    // 'error' would take the process down. A refused socket has nothing left to say: end it.
    ws.on("error", () => ws.terminate());
    if (retryAfterMs !== undefined) {
      ws.send(JSON.stringify({ type: "status", code: "relay.rate_limited", retry_after_ms: retryAfterMs }));
    }
    ws.close(code, CLOSE_REASON[code] ?? "");
    setTimeout(() => ws.terminate(), REJECT_GRACE_MS).unref();
  });
}

/**
 * The upgrade pipeline: path, upgrade rate per IP, auth parse, admission, hub id, connection caps, then accept.
 * The caps are re-checked after the async admission, and from there to `accept` everything is synchronous, so two
 * concurrent upgrades cannot both take the last slot.
 */
export async function handleUpgrade(host: UpgradeHost, req: IncomingMessage, socket: Duplex, head: Buffer) {
  socket.on("error", () => socket.destroy());
  const path = requestPath(req.url);
  if (path === undefined) {
    host.count("relay_upgrades_total", { role: "none", result: "bad_request" });
    return rejectHttp(socket, "400 Bad Request");
  }
  const url = new URL(req.url ?? "/", "http://relay.invalid"); // parses: requestPath just did
  const role: Role | undefined = path === "/v1/daemon" ? "daemon" : path === "/v1/viewer" ? "viewer" : undefined;
  if (!role) {
    host.count("relay_upgrades_total", { role: "none", result: "not_found" });
    return rejectHttp(socket, "404 Not Found");
  }
  const wss = host.wss[role];
  const ip = resolveClientIp(req.socket.remoteAddress, req.headers["x-forwarded-for"], host.isTrustedProxy);
  const forwarded =
    req.headers["x-forwarded-for"] !== undefined ||
    req.headers.forwarded !== undefined ||
    req.headers["x-real-ip"] !== undefined;
  if (forwarded && !warnedUntrustedProxy && !host.isTrustedProxy(req.socket.remoteAddress ?? "")) {
    // Behind a proxy that is not listed, every client shares the proxy's address: per-IP limits become global.
    warnedUntrustedProxy = true;
    host.warn("proxy_headers_untrusted", {
      peer: req.socket.remoteAddress,
      hint: "per-IP limits key on this peer address; list the proxy with --trusted-proxy (trustedProxies)",
    });
  }
  const reject = (result: string, code: number, retryAfterMs?: number) => {
    host.refused?.();
    host.count("relay_upgrades_total", { role, result });
    rejectWithClose(wss, req, socket, head, code, retryAfterMs);
  };

  const key = limitKey(ip);
  const auth = parseUpgradeAuth(req.headers.authorization, req.headers["sec-websocket-protocol"]);
  const token = auth.ok ? auth.token : undefined;
  const failedBucket = token === undefined ? host.failed.anonymous : host.failed.token;
  const digest = token === undefined ? undefined : sha256(token).toString("base64url");
  /** Over a budget: a 4008 with retry_after_ms, and past twice the budget a plain 429 that skips the handshake. */
  const limited = (rate: { retryAfterMs: number; overBy: number }, result: string) => {
    if (rate.overBy > host.limits.upgradesPerMinutePerIp) {
      host.refused?.();
      host.count("relay_upgrades_total", { role, result: `${result}_http` });
      return rejectHttp(socket, "429 Too Many Requests", [`Retry-After: ${Math.ceil(rate.retryAfterMs / 1000)}\r\n`]);
    }
    return reject(result, CLOSE.rateLimited, rate.retryAfterMs);
  };
  /** Refused before or by admission: counts toward this IP's failed budget, never the admitted one. */
  const fail = (result: string, code: number, retryAfterMs?: number) => {
    failedBucket.hit(key, host.now());
    return reject(result, code, retryAfterMs);
  };

  // An IP that has spent its failed budget is refused before admission, except for a token already admitted from it.
  if (!failedBucket.peek(key, host.now()).allowed && !(digest !== undefined && host.recentTokens.has(key, digest))) {
    const rate = failedBucket.hit(key, host.now());
    if (!rate.allowed) return limited(rate, "rate_limited_failed");
  }
  // Admitted upgrades have their own budget. Only admitted upgrades fill it, so only token holders can spend it.
  if (!host.limiter.peek(key, host.now()).allowed) {
    const rate = host.limiter.hit(key, host.now());
    if (!rate.allowed) return limited(rate, "rate_limited");
  }

  if (!auth.ok) return fail("unauthorized", CLOSE.unauthorized);

  let hub: string | undefined;
  if (role === "viewer") {
    const hubs = url.searchParams.getAll("hub");
    hub = hubs.length === 1 && HUB_ID.test(hubs[0]!) ? hubs[0] : undefined;
  }

  // A viewer cut for flooding or not reading waits, longer after each cut past the first, before it may attach to
  // that hub from that IP again. Only cuts count: an honest reconnect after a network blip is never delayed. Never
  // keyed by token (one token may serve every viewer) nor by IP alone (an office or CGNAT shares one).
  if (hub) {
    const wait = host.backoff(ip, hub);
    if (wait > 0) return fail("backoff", CLOSE.rateLimited, wait);
  }

  // Upgrades waiting on admission hold sockets too: they count toward the total cap before admission is asked.
  if (host.connectionCount() >= host.limits.maxConnections) {
    return fail("cap_total", CLOSE.rateLimited, CAP_RETRY_AFTER_MS);
  }
  if (host.overMemory?.()) return fail("memory", CLOSE.rateLimited, CAP_RETRY_AFTER_MS);

  // Admission gets registerTimeoutMs to answer; past it the socket is refused with 1011 and its signal aborts.
  let decision: AdmissionResult;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), host.limits.registerTimeoutMs);
  try {
    const origin = req.headers.origin;
    const signal = host.signal ? AbortSignal.any([host.signal, deadline.signal]) : deadline.signal;
    const timedOut = new Promise<never>((_, fail) =>
      deadline.signal.addEventListener("abort", () => fail(new AdmissionTimeout()), { once: true }),
    );
    decision = await Promise.race([
      host.admission({
        role,
        token: auth.token,
        ip,
        forwarded,
        signal,
        ...(origin !== undefined ? { origin } : {}),
        ...(hub ? { hub } : {}),
      }),
      timedOut,
    ]);
  } catch (error) {
    const timeout = error instanceof AdmissionTimeout;
    host.limitedWarn(timeout ? "admission_timeout" : "admission_error", ip, {
      role,
      ip,
      error: error instanceof Error ? error.message : String(error),
    });
    return fail(timeout ? "admission_timeout" : "admission_error", CLOSE.internalError);
  } finally {
    clearTimeout(timer);
  }
  if (socket.destroyed) return;
  if (!decision.ok) {
    return fail(
      decision.code === "relay.forbidden" ? "forbidden" : "unauthorized",
      decision.code === "relay.forbidden" ? CLOSE.forbidden : CLOSE.unauthorized,
    );
  }
  // Admitted: from here the upgrade spends the admitted budget, and its token is remembered for this IP.
  const admitted = host.limiter.hit(key, host.now());
  if (!admitted.allowed) return reject("rate_limited", CLOSE.rateLimited, admitted.retryAfterMs);
  if (digest !== undefined) host.recentTokens.remember(key, digest);
  if (role === "viewer" && !hub) return reject("hub_unknown", CLOSE.hubUnknown);
  if (role === "daemon" && !host.originKnown()) {
    host.limitedWarn("daemon_refused_no_origin", ip, { ip });
    return reject("no_origin", CLOSE.internalError);
  }

  const { limits } = host;
  if (host.connectionCount() >= limits.maxConnections)
    return reject("cap_total", CLOSE.rateLimited, CAP_RETRY_AFTER_MS);
  if (host.ipCount(ip) >= limits.maxConnectionsPerIp) return reject("cap_ip", CLOSE.rateLimited, CAP_RETRY_AFTER_MS);
  if (hub && host.hubViewerCount(hub) >= limits.maxViewersPerHub) {
    return reject("cap_hub", CLOSE.rateLimited, CAP_RETRY_AFTER_MS);
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    host.count("relay_upgrades_total", { role, result: "accepted" });
    host.accept(role, ws, {
      ip,
      ...(hub ? { hub } : {}),
      ...(decision.principal ? { principal: decision.principal } : {}),
    });
  });
}

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sha256 } from "./security.js";

interface HttpHost {
  /** SHA-256 of the admin token. Without it `/metrics` does not exist. */
  adminDigest: Buffer | undefined;
  renderMetrics(): string;
}

/**
 * Every response closes its socket (`Connection: close`): without keep-alive a client cannot hold a socket open,
 * still uncounted by the session caps, with a stream of cheap requests.
 */
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    connection: "close",
    ...headers,
  });
  res.end(JSON.stringify(body));
};

function bearer(req: IncomingMessage): string | undefined {
  const match = /^Bearer ([!#$%&'*+.^_`|~0-9A-Za-z-]+)$/i.exec(req.headers.authorization ?? "");
  return match?.[1];
}

/**
 * The path of a request target, or undefined when it does not parse (`//x:99999`, `//[`, `//%zz`, `//a b`): the
 * caller answers 400. `new URL` throws on those, and a throw in a request handler would crash the process.
 */
export function requestPath(target: string | undefined): string | undefined {
  try {
    return new URL(target ?? "/", "http://relay.invalid").pathname;
  } catch {
    return undefined;
  }
}

/** `/health`, `/metrics` (admin token), 400 for a target that does not parse, 404 for everything else (wire 6.4). */
export function createHttpHandler(host: HttpHost): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const path = requestPath(req.url);
    if (path === undefined) return json(res, 400, { ok: false });
    const read = req.method === "GET" || req.method === "HEAD";
    if (path === "/health") {
      if (!read) return json(res, 405, { ok: false }, { allow: "GET, HEAD" });
      return json(res, 200, { ok: true });
    }
    if (path === "/metrics" && host.adminDigest) {
      if (!read) return json(res, 405, { ok: false }, { allow: "GET, HEAD" });
      const token = bearer(req);
      if (!token || !timingSafeEqual(sha256(token), host.adminDigest)) {
        return json(res, 401, { ok: false }, { "www-authenticate": 'Bearer realm="viewport-relay"' });
      }
      res.writeHead(200, {
        "content-type": "text/plain; version=0.0.4; charset=utf-8",
        "cache-control": "no-store",
        connection: "close",
      });
      res.end(host.renderMetrics());
      return;
    }
    if (path === "/v1/daemon" || path === "/v1/viewer") {
      return json(res, 426, { ok: false }, { upgrade: "websocket", connection: "Upgrade, close" });
    }
    json(res, 404, { ok: false });
  };
}

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { sha256 } from "./security.js";

export interface HttpHost {
  /** SHA-256 of the admin token. Without it `/metrics` does not exist. */
  adminDigest: Buffer | undefined;
  renderMetrics(): string;
}

const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
};

function bearer(req: IncomingMessage): string | undefined {
  const match = /^Bearer ([!#$%&'*+.^_`|~0-9A-Za-z-]+)$/i.exec(req.headers.authorization ?? "");
  return match?.[1];
}

/** `/health`, `/metrics` (admin token), and 404 for everything else (wire 6.4). */
export function createHttpHandler(host: HttpHost): (req: IncomingMessage, res: ServerResponse) => void {
  return (req, res) => {
    const path = new URL(req.url ?? "/", "http://relay.invalid").pathname;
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
      res.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8", "cache-control": "no-store" });
      res.end(host.renderMetrics());
      return;
    }
    if (path === "/v1/daemon" || path === "/v1/viewer") {
      return json(res, 426, { ok: false }, { upgrade: "websocket", connection: "Upgrade" });
    }
    json(res, 404, { ok: false });
  };
}

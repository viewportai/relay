import { type ClientOptions, WebSocket } from "ws";

export interface Raw {
  ws: WebSocket;
  /** Every message so far: text as string, binary as Buffer. */
  messages: (string | Buffer)[];
  next(timeoutMs?: number): Promise<string | Buffer>;
  closed: Promise<{ code: number; reason: string }>;
  opened: Promise<void>;
}

/** A bare WebSocket that records everything, for poking the relay off the happy path. */
export function raw(url: string, options: ClientOptions & { protocols?: string[] } = {}): Raw {
  const { protocols, ...rest } = options;
  const ws = new WebSocket(url, protocols ?? [], rest);
  const messages: (string | Buffer)[] = [];
  let taken = 0;
  const waiters: (() => void)[] = [];
  ws.on("error", () => {});
  ws.on("message", (data, isBinary) => {
    const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    messages.push(isBinary ? bytes : bytes.toString("utf8"));
    for (const w of waiters.splice(0)) w();
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.on("close", (code, reason) => {
      resolve({ code, reason: reason.toString() });
      for (const w of waiters.splice(0)) w();
    }),
  );
  const opened = new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
    ws.once("close", () => reject(new Error("closed before open")));
  });
  opened.catch(() => {});
  return {
    ws,
    messages,
    closed,
    opened,
    async next(timeoutMs = 5_000) {
      const deadline = Date.now() + timeoutMs;
      while (messages.length <= taken) {
        if (ws.readyState === WebSocket.CLOSED) throw new Error("closed");
        const left = deadline - Date.now();
        if (left <= 0) throw new Error("timeout");
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, left);
          waiters.push(() => {
            clearTimeout(t);
            resolve();
          });
        });
      }
      return messages[taken++]!;
    },
  };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll until `check` is true. */
export async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await sleep(5);
  }
}

export const TOKEN = "t0ken-for-both-roles-0123456789";
export const DAEMON_TOKEN = "daemon-only-token-0123456789";
export const VIEWER_TOKEN = "viewer-only-token-0123456789";
export const ADMIN_TOKEN = "admin-t0ken-for-tests-0123456789";

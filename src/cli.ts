import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { type Admission, checkToken, openAdmission, tokenAdmission } from "./admission.js";
import { RelayError } from "./errors.js";
import { DEFAULT_LIMITS, type RelayLimits } from "./limits.js";
import { createRelay, type ListenOptions, type Logger, type Relay, type RelayOptions } from "./relay.js";
import { isLoopbackHost } from "./security.js";
import { RELAY_VERSION } from "./version.js";

export const USAGE = `viewport-relay ${RELAY_VERSION}: route Viewport daemons to viewers (wire contract v1)

Usage: viewport-relay [options]

  --token <t>            admits daemons and viewers           VIEWPORT_RELAY_TOKEN
  --daemon-token <t>     admits daemons (repeatable)          VIEWPORT_RELAY_DAEMON_TOKENS (comma separated)
  --viewer-token <t>     admits viewers (repeatable)          VIEWPORT_RELAY_VIEWER_TOKENS (comma separated)
  --open                 no tokens; loopback only, never proxied or cross-origin
                         every local process is admitted, sandboxed agents included: they can register hubs
                         and fill viewer slots (not read channels); development only
  --host <h>             default 127.0.0.1                    VIEWPORT_RELAY_HOST
  --port <n>             default 7072                         VIEWPORT_RELAY_PORT
  --public-url <url>     the URL daemons dial (wss://...)     VIEWPORT_RELAY_PUBLIC_URL
                         default: ws(s)://<host>:<port> with the host exactly as given; prefer 127.0.0.1 to localhost
  --admin-token <t>      enables GET /metrics                 VIEWPORT_RELAY_ADMIN_TOKEN
  --trusted-proxy <ip>   honour X-Forwarded-For (repeatable)  VIEWPORT_RELAY_TRUSTED_PROXIES
                         from this peer; only X-Forwarded-For is read, not Forwarded or X-Real-IP
  --tls-cert <file>      serve wss:// directly                VIEWPORT_RELAY_TLS_CERT
  --tls-key <file>                                            VIEWPORT_RELAY_TLS_KEY
  --limit <name=value>   override a limit (repeatable)        VIEWPORT_RELAY_<SNAKE_CASE_NAME>, e.g. VIEWPORT_RELAY_MAX_MESSAGE_BYTES
                         limits: ${Object.keys(DEFAULT_LIMITS).join(", ")}
  -h, --help
  -v, --version
`;

const snake = (name: string) => name.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase();
const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((v) => v.trim())
    .filter(Boolean);

interface CliConfig {
  relay: RelayOptions;
  listen: ListenOptions;
}

/** Flags override env. Refuses to run with no token unless `--open` on loopback (DESIGN 3). */
export function parseCli(argv: readonly string[], env: NodeJS.ProcessEnv): CliConfig | "help" | "version" {
  const { values } = parseArgs({
    args: [...argv],
    strict: true,
    options: {
      token: { type: "string" },
      "daemon-token": { type: "string", multiple: true },
      "viewer-token": { type: "string", multiple: true },
      open: { type: "boolean" },
      host: { type: "string" },
      port: { type: "string" },
      "public-url": { type: "string" },
      "admin-token": { type: "string" },
      "trusted-proxy": { type: "string", multiple: true },
      "tls-cert": { type: "string" },
      "tls-key": { type: "string" },
      limit: { type: "string", multiple: true },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
  if (values.help) return "help";
  if (values.version) return "version";

  const host = values.host ?? env.VIEWPORT_RELAY_HOST ?? "127.0.0.1";
  const portText = values.port ?? env.VIEWPORT_RELAY_PORT ?? "7072";
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port > 65535)
    throw new RelayError("relay.invalid_config", `Invalid port "${portText}".`);

  const token = values.token ?? (env.VIEWPORT_RELAY_TOKEN || undefined);
  const daemons = values["daemon-token"] ?? list(env.VIEWPORT_RELAY_DAEMON_TOKENS);
  const viewers = values["viewer-token"] ?? list(env.VIEWPORT_RELAY_VIEWER_TOKENS);
  let admission: Admission;
  if (values.open) {
    if (token || daemons.length || viewers.length) {
      throw new RelayError("relay.invalid_config", "--open cannot be combined with tokens.");
    }
    if (!isLoopbackHost(host)) throw new RelayError("relay.invalid_config", "--open only binds to loopback.");
    admission = openAdmission();
  } else {
    if (!token && daemons.length === 0 && viewers.length === 0) {
      throw new RelayError(
        "relay.invalid_config",
        'No token. Set VIEWPORT_RELAY_TOKEN="$(openssl rand -hex 32)" (--token works too, but shows in ps), or --open on loopback.',
      );
    }
    // Name the flag or variable a bad token came from before the library checks it again.
    if (token) checkToken(token, values.token ? "--token" : "VIEWPORT_RELAY_TOKEN");
    for (const t of daemons) checkToken(t, values["daemon-token"] ? "--daemon-token" : "VIEWPORT_RELAY_DAEMON_TOKENS");
    for (const t of viewers) checkToken(t, values["viewer-token"] ? "--viewer-token" : "VIEWPORT_RELAY_VIEWER_TOKENS");
    admission = tokenAdmission({ ...(token ? { token } : {}), daemons, viewers });
  }

  const limits: Partial<RelayLimits> = {};
  for (const name of Object.keys(DEFAULT_LIMITS) as (keyof RelayLimits)[]) {
    const fromEnv = env[`VIEWPORT_RELAY_${snake(name)}`];
    if (fromEnv !== undefined) limits[name] = Number(fromEnv);
  }
  for (const entry of values.limit ?? []) {
    const parts = entry.split("=");
    if (parts.length !== 2) {
      throw new RelayError("relay.invalid_config", `Invalid --limit "${entry}": expected name=value.`);
    }
    const [name = "", value = ""] = parts;
    if (!Object.hasOwn(DEFAULT_LIMITS, name)) throw new RelayError("relay.invalid_config", `Unknown limit "${name}".`);
    limits[name as keyof RelayLimits] = Number(value);
  }

  const cert = values["tls-cert"] ?? env.VIEWPORT_RELAY_TLS_CERT;
  const key = values["tls-key"] ?? env.VIEWPORT_RELAY_TLS_KEY;
  if ((cert === undefined) !== (key === undefined)) {
    throw new RelayError("relay.invalid_config", "--tls-cert and --tls-key go together.");
  }
  const publicUrl = values["public-url"] ?? env.VIEWPORT_RELAY_PUBLIC_URL;
  const adminToken = values["admin-token"] ?? env.VIEWPORT_RELAY_ADMIN_TOKEN;
  const trustedProxies = values["trusted-proxy"] ?? list(env.VIEWPORT_RELAY_TRUSTED_PROXIES);
  return {
    relay: {
      admission,
      limits,
      trustedProxies,
      ...(publicUrl ? { publicUrl } : {}),
      ...(adminToken ? { adminToken } : {}),
    },
    listen: {
      host,
      port,
      ...(cert && key ? { tls: { cert: readFileSync(cert), key: readFileSync(key) } } : {}),
    },
  };
}

/** One JSON line per event on stderr. Never logs tokens. */
export const jsonLogger = (write: (line: string) => void): Logger => {
  const log =
    (level: string) =>
    (message: string, fields: Record<string, unknown> = {}) =>
      write(`${JSON.stringify({ time: new Date().toISOString(), level, message, ...fields })}\n`);
  return { debug() {}, info: log("info"), warn: log("warn"), error: log("error") };
};

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  io: { out: (s: string) => void; err: (s: string) => void },
): Promise<{ code: number; relay?: Relay }> {
  let config: ReturnType<typeof parseCli>;
  try {
    config = parseCli(argv, env);
  } catch (error) {
    io.err(`viewport-relay: ${error instanceof Error ? error.message : String(error)}\n`);
    return { code: 2 };
  }
  if (config === "help") {
    io.out(USAGE);
    return { code: 0 };
  }
  if (config === "version") {
    io.out(`${RELAY_VERSION}\n`);
    return { code: 0 };
  }
  try {
    const relay = createRelay({ ...config.relay, logger: jsonLogger(io.err) });
    const { url, origin } = await relay.listen(config.listen);
    io.err(`viewport-relay ${RELAY_VERSION} listening on ${url} (origin ${origin})\n`);
    return { code: 0, relay };
  } catch (error) {
    io.err(`viewport-relay: ${error instanceof Error ? error.message : String(error)}\n`);
    return { code: 1 };
  }
}

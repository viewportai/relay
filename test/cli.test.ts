import { describe, expect, test } from "vitest";
import { checkToken, openAdmission } from "../src/admission.js";
import { jsonLogger, parseCli, runCli, USAGE } from "../src/cli.js";
import { createRelay } from "../src/relay.js";
import { connectDaemon } from "../src/testing/index.js";
import { DAEMON_TOKEN, TOKEN, VIEWER_TOKEN } from "./helpers.js";

const io = () => {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
};

describe("viewport-relay CLI (DESIGN 3)", () => {
  test("refuses to start with no token", () => {
    expect(() => parseCli([], {})).toThrow(/No token/);
  });

  test("--open only on loopback and never with tokens", () => {
    expect(parseCli(["--open"], {})).toMatchObject({ listen: { host: "127.0.0.1", port: 7072 } });
    expect(() => parseCli(["--open", "--host", "0.0.0.0"], {})).toThrow(/loopback/);
    expect(() => parseCli(["--open", "--token", TOKEN], {})).toThrow(/--open/);
  });

  test("flags override env; env lists are comma separated; limits by flag or env", () => {
    const config = parseCli(["--port", "9000", "--limit", "maxViewersPerHub=3"], {
      VIEWPORT_RELAY_TOKEN: TOKEN,
      VIEWPORT_RELAY_PORT: "8000",
      VIEWPORT_RELAY_HOST: "0.0.0.0",
      VIEWPORT_RELAY_PUBLIC_URL: "wss://relay.example",
      VIEWPORT_RELAY_ADMIN_TOKEN: "admin-token-0123456789",
      VIEWPORT_RELAY_TRUSTED_PROXIES: "10.0.0.0/8, 10.1.1.1",
      VIEWPORT_RELAY_DAEMON_TOKENS: "daemon-a-7f3k9q2m1x8z,daemon-b-4h6w0p5c2v9n",
      VIEWPORT_RELAY_MAX_MESSAGE_BYTES: "2048",
    });
    expect(config).toMatchObject({
      listen: { host: "0.0.0.0", port: 9000 },
      relay: {
        publicUrl: "wss://relay.example",
        adminToken: "admin-token-0123456789",
        trustedProxies: ["10.0.0.0/8", "10.1.1.1"],
        limits: { maxMessageBytes: 2048, maxViewersPerHub: 3 },
      },
    });
  });

  test("bad input is a config error", () => {
    const env = { VIEWPORT_RELAY_TOKEN: TOKEN };
    expect(() => parseCli(["--port", "99999"], env)).toThrow(/port/);
    expect(() => parseCli(["--port", "abc"], env)).toThrow(/port/);
    expect(() => parseCli(["--limit", "nope=1"], env)).toThrow(/Unknown limit/);
    // Inherited Object properties are not limits.
    for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(() => parseCli(["--limit", `${name}=5`], env)).toThrow(/Unknown limit/);
    }
    expect(() => parseCli(["--tls-cert", "x.pem"], env)).toThrow(/go together/);
    expect(() => parseCli(["--wat"], env)).toThrow();
    // A bad token names the flag or variable it came from.
    expect(() => parseCli(["--token", "short"], {})).toThrow(/^--token: .*at least 16/);
    expect(() => parseCli([], { VIEWPORT_RELAY_TOKEN: "short" })).toThrow(/^VIEWPORT_RELAY_TOKEN: /);
    expect(() => parseCli(["--daemon-token", "short"], {})).toThrow(/^--daemon-token: /);
    expect(() => parseCli([], { VIEWPORT_RELAY_DAEMON_TOKENS: "short" })).toThrow(/^VIEWPORT_RELAY_DAEMON_TOKENS: /);
    expect(() => parseCli(["--viewer-token", "short"], {})).toThrow(/^--viewer-token: /);
    expect(() => parseCli([], { VIEWPORT_RELAY_VIEWER_TOKENS: "short" })).toThrow(/^VIEWPORT_RELAY_VIEWER_TOKENS: /);
    expect(() => parseCli(["--limit", "maxConnections=5=6"], env)).toThrow(/expected name=value/);
    expect(() => parseCli(["--limit", "maxConnections"], env)).toThrow(/expected name=value/);
    // Long enough but not random: refused at startup, naming where the token came from.
    expect(() => parseCli(["--token", "aaaaaaaaaaaaaaaaaaaaaaaa"], {})).toThrow(/^--token: .*too regular/);
    expect(() => parseCli([], { VIEWPORT_RELAY_TOKEN: "abababababababababababab" })).toThrow(/too regular/);
    expect(() => parseCli(["--viewer-token", "ABCDEFGHIJKLMNOPQRSTUVWX"], {})).toThrow(/too regular/);
    expect(() => parseCli(["--admin-token", "zzzzzzzzzzzzzzzzzzzz", "--token", TOKEN], {})).not.toThrow(); // checked by createRelay
    expect(parseCli(["--help"], {})).toBe("help");
    expect(parseCli(["-v"], {})).toBe("version");
  });

  test("runCli: help, version, errors, and a real relay that registers a daemon", async () => {
    const help = io();
    expect((await runCli(["--help"], {}, help.io)).code).toBe(0);
    expect(help.out.join("")).toBe(USAGE);
    const version = io();
    expect((await runCli(["--version"], {}, version.io)).code).toBe(0);
    expect(version.out.join("")).toMatch(/^\d+\.\d+\.\d+\n$/);
    const bad = io();
    expect((await runCli([], {}, bad.io)).code).toBe(2);
    expect(bad.err.join("")).toMatch(/No token/);
    const unlistenable = io();
    expect((await runCli(["--token", TOKEN, "--host", "0.0.0.0", "--port", "0"], {}, unlistenable.io)).code).toBe(1);
    expect(unlistenable.err.join("")).toMatch(/--public-url or VIEWPORT_RELAY_PUBLIC_URL/);
    const regularAdmin = io();
    expect((await runCli(["--token", TOKEN, "--admin-token", "zzzzzzzzzzzzzzzzzzzz"], {}, regularAdmin.io)).code).toBe(
      1,
    );
    expect(regularAdmin.err.join("")).toMatch(/adminToken: .*too regular/);

    const run = io();
    const { code, relay } = await runCli(["--token", TOKEN, "--port", "0"], {}, run.io);
    expect(code).toBe(0);
    const url = /listening on (\S+) /.exec(run.err.join(""))?.[1];
    expect(url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
    const daemon = await connectDaemon(url!, { origin: relay!.origin!, token: TOKEN });
    expect(run.err.join("")).toContain('"message":"hub_online"');
    expect(run.err.join("")).not.toContain(TOKEN);
    daemon.ws.terminate();
    await relay!.close();
  });

  // A VIEWPORT_RELAY_TOKEN left exported while switching to per-role lists keeps admitting both roles.
  test("logs the admission mode at startup and warns loudly when a shared token sits beside per-role tokens", async () => {
    const mixed = io();
    const { code, relay } = await runCli(
      ["--port", "0"],
      {
        VIEWPORT_RELAY_TOKEN: TOKEN,
        VIEWPORT_RELAY_DAEMON_TOKENS: DAEMON_TOKEN,
        VIEWPORT_RELAY_VIEWER_TOKENS: VIEWER_TOKEN,
      },
      mixed.io,
    );
    expect(code).toBe(0);
    await relay!.close();
    const lines = mixed.err
      .join("")
      .split("\n")
      .filter((l) => l.startsWith("{"));
    const events = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(events.find((e) => e.message === "admission")).toMatchObject({
      level: "info",
      mode: "shared_and_per_role",
      shared_token: true,
      daemon_tokens: 1,
      viewer_tokens: 1,
    });
    expect(events.find((e) => e.message === "shared_token_with_role_tokens")).toMatchObject({
      level: "warn",
      source: "VIEWPORT_RELAY_TOKEN",
    });
    expect(mixed.err.join("")).toMatch(/viewport-relay: WARNING: .*unset VIEWPORT_RELAY_TOKEN/);
    for (const t of [TOKEN, DAEMON_TOKEN, VIEWER_TOKEN]) expect(mixed.err.join("")).not.toContain(t);

    const modes: [string[], NodeJS.ProcessEnv, string][] = [
      [[], { VIEWPORT_RELAY_TOKEN: TOKEN }, "shared"],
      [["--daemon-token", DAEMON_TOKEN, "--viewer-token", VIEWER_TOKEN], {}, "per_role"],
      [["--open"], {}, "open"],
    ];
    for (const [argv, env, mode] of modes) {
      const config = parseCli(argv, env);
      if (typeof config === "string") throw new Error("expected a config");
      expect(config.notices).toEqual([
        expect.objectContaining({ event: "admission", fields: expect.objectContaining({ mode }) }),
      ]);
    }
    const flag = parseCli(["--token", TOKEN, "--daemon-token", DAEMON_TOKEN], {});
    if (typeof flag === "string") throw new Error("expected a config");
    expect(flag.notices.find((n) => n.level === "warn")?.fields.source).toBe("--token");
  });

  test("--open is refused with a non-loopback public URL, from the flag or the environment", async () => {
    expect(() => parseCli(["--open", "--public-url", "wss://relay.example"], {})).toThrow(
      /--open cannot be combined with a non-loopback public URL/,
    );
    expect(() => parseCli(["--open"], { VIEWPORT_RELAY_PUBLIC_URL: "ws://10.0.0.5:7072" })).toThrow(/non-loopback/);
    expect(parseCli(["--open", "--public-url", "ws://127.0.0.1:7072"], {})).toMatchObject({
      relay: { publicUrl: "ws://127.0.0.1:7072" },
    });
    const bad = io();
    expect((await runCli(["--open", "--public-url", "wss://relay.example"], {}, bad.io)).code).toBe(2);
    expect(bad.err.join("")).toMatch(/non-loopback public URL/);
    // The library refuses the same combination.
    expect(() => createRelay({ admission: openAdmission(), publicUrl: "wss://relay.example" })).toThrow(
      /openAdmission\(\) cannot be combined with a non-loopback publicUrl/,
    );
  });

  // The relay's examples and the daemon repo's docs once hardcoded these, so they are refused by name.
  test("tokens the examples once published are refused everywhere a token is checked", () => {
    const published = [
      "example-token-0123456789abcdef",
      "admin-token-0123456789abcdef",
      "daemon-token-0123456789abcdef",
      "viewer-token-0123456789abcdef",
      "not-a-token-0123456789abcdef",
      "relay-token-0123456789abcdef",
      "real-relay-token-0123456789",
      "local-token-0123456789abcdef",
    ];
    for (const t of published) {
      expect(() => checkToken(t, "token")).toThrow(/published in the relay's examples/);
      expect(() => parseCli(["--token", t], {})).toThrow(/^--token: .*published/);
      expect(() => parseCli([], { VIEWPORT_RELAY_VIEWER_TOKENS: t })).toThrow(/published/);
    }
    expect(() => createRelay({ admission: openAdmission(), adminToken: published[1] })).toThrow(/published/);
    // Matching is by exact name; a near copy falls to the entropy check instead (its hex run is half the token).
    expect(() => checkToken("example-token-0123456789abcdeF", "token")).toThrow(/too regular/);
  });

  test("jsonLogger writes one JSON line per event and drops debug", () => {
    const lines: string[] = [];
    const log = jsonLogger((l) => lines.push(l));
    log.debug("hidden");
    log.warn("w", { a: 1 });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: "warn", message: "w", a: 1 });
  });
});

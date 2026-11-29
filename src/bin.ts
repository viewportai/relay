#!/usr/bin/env node
import { runCli } from "./cli.js";

// Defense in depth: the relay handles every error it can see. Anything that still escapes is logged and the process
// exits non-zero, so a supervisor restarts it; it never keeps running in an unknown state.
process.on("uncaughtException", (error) => {
  process.stderr.write(
    `${JSON.stringify({ time: new Date().toISOString(), level: "error", message: "uncaught_exception", error: error instanceof Error ? (error.stack ?? error.message) : String(error) })}\n`,
  );
  process.exit(1);
});

const { code, relay } = await runCli(process.argv.slice(2), process.env, {
  out: (s) => process.stdout.write(s),
  err: (s) => process.stderr.write(s),
});
if (!relay) process.exit(code);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void relay.close().then(() => process.exit(0));
  });
}

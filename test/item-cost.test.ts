// What one queued message really costs the relay, measured, against what the budgets charge for it (ITEM_COST).
// The measurement runs in a child process with --expose-gc so a full GC precedes each reading.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { build } from "esbuild";
import { expect, test } from "vitest";
import { ITEM_COST } from "../src/relay.js";

interface Measured {
  items: number;
  bytes: number;
}

test("ITEM_COST is at least the measured heap and buffer memory of one queued 1-byte message, in every case", async () => {
  const dir = mkdtempSync(join(tmpdir(), "relay-item-cost-"));
  try {
    const outfile = join(dir, "child.cjs");
    await build({
      entryPoints: [join(import.meta.dirname, "fixtures/item-cost.child.ts")],
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["bufferutil", "utf-8-validate"],
      outfile,
      logLevel: "warning",
    });
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--expose-gc", "--max-old-space-size=512", outfile],
      { timeout: 400_000, killSignal: "SIGKILL" },
    );
    const results = JSON.parse(stdout.trim().split("\n").at(-1)!) as Record<string, Measured>;
    console.log(`ITEM_COST ${ITEM_COST}; measured bytes per queued item: ${JSON.stringify(results)}`);
    for (const [name, m] of Object.entries(results)) {
      // Enough items queued that the reading is the queue's and not noise.
      expect(m.items, name).toBeGreaterThanOrEqual(400);
      // Median of several samples, negatives clamped to 0; only the upper bound is meaningful.
      expect(ITEM_COST, name).toBeGreaterThanOrEqual(m.bytes);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 450_000);

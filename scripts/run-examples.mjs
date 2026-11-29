// `make examples`: run every examples/ts/<name>/main.ts end to end, one process each, with Node's type stripping
// against the built package (build dist/ first; the package resolves itself by name). No tokens or keys from the
// environment reach the examples. Fails on a non-zero exit or a run longer than the timeout.
// `node scripts/run-examples.mjs <dir>` runs `<dir>/<name>/main.js` instead (built by `make examples-js`), with no
// type stripping, so CI can run the examples against dist/ on the oldest Node the package supports.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const dir = join(root, "examples", "ts");
const compiled = process.argv[2] ? join(process.cwd(), process.argv[2]) : undefined;
const env = { ...process.env };
for (const key of Object.keys(env)) if (/API_KEY|TOKEN|SECRET/i.test(key)) delete env[key];

if (!existsSync(join(root, "dist", "index.js"))) {
  console.error("examples: dist/ is missing; build it first with `corepack pnpm exec tsup` (or `make build`)");
  process.exit(1);
}
const names = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "main.ts")))
  .map((d) => d.name)
  .sort();
let failed = 0;
for (const name of names) {
  const started = Date.now();
  const args = compiled
    ? [join(compiled, name, "main.js")]
    : ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(dir, name, "main.ts")];
  const run = spawnSync(process.execPath, args, { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  const ok = run.status === 0;
  if (!ok) failed++;
  const why = run.error ? run.error.message : `exit ${run.status}`;
  console.log(`== ${name}: ${ok ? `ok (${Date.now() - started} ms)` : why}`);
  process.stdout.write(`${run.stdout}${run.stderr}`.replace(/^(?=.)/gm, "   "));
}
console.log(`examples: ${names.length - failed}/${names.length} passed (Node ${process.versions.node})`);
process.exit(failed === 0 ? 0 : 1);

// `make docs`: checks the prose that ships with the repo.
// - No em dashes in Markdown, MDX or examples.
// - Relative links in Markdown and MDX resolve.
// - A README fence whose info string names `example=<name>#<region>` matches that region of
//   examples/ts/<name>/main.ts exactly, so the README shows code that `make examples` runs.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const root = join(import.meta.dirname, "..");
const skip = new Set(["node_modules", "dist", "coverage", ".git", ".pack"]);
const files = [];
const walk = (dir) => {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(e.name)) continue;
    const path = join(dir, e.name);
    if (e.isDirectory()) walk(path);
    else if (/\.(md|mdx|ya?ml)$/.test(e.name) || (path.includes("/examples/") && e.name.endsWith(".ts")))
      files.push(path);
  }
};
walk(root);

let failed = 0;
const fail = (msg) => {
  failed++;
  console.log(`FAIL ${msg}`);
};
const region = (src, name) => {
  const lines = src.split("\n");
  const start = lines.findIndex((l) => l.trim() === `// #region ${name}`);
  if (start < 0) return undefined;
  const end = lines.findIndex((l, i) => i > start && l.trim() === "// #endregion");
  return end < 0 ? undefined : lines.slice(start + 1, end).join("\n");
};

let fences = 0;
for (const file of files) {
  const rel = relative(root, file);
  const text = readFileSync(file, "utf8");
  if (text.includes("—")) fail(`${rel}: contains an em dash`);
  if (!/\.mdx?$/.test(file)) continue;
  for (const m of text.matchAll(/\]\((?!https?:|#|mailto:)([^)\s]+)\)/g)) {
    const target = m[1].split("#")[0];
    if (target && !existsSync(join(dirname(file), target))) fail(`${rel}: broken link ${m[1]}`);
  }
  for (const m of text.matchAll(/^```ts example=([a-z0-9-]+)#([a-z0-9-]+)\n([\s\S]*?)^```/gm)) {
    fences++;
    const [, name, id, code] = m;
    const example = join(root, "examples", "ts", name, "main.ts");
    const want = existsSync(example) ? region(readFileSync(example, "utf8"), id) : undefined;
    if (want === undefined) fail(`${rel}: example=${name}#${id} does not exist`);
    else if (code.trimEnd() !== want.trimEnd()) fail(`${rel}: fence differs from examples/ts/${name}/main.ts#${id}`);
  }
}
console.log(`docs: ${files.length} files, ${fences} example fences, ${failed} problem(s)`);
process.exit(failed === 0 ? 0 : 1);

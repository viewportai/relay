import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "testing/index": "src/testing/index.ts",
    bin: "src/bin.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  splitting: true,
  target: "es2022",
  platform: "node",
  external: ["ws"],
});

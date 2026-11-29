# Contributing to Viewport Relay

Thanks for helping. This repo is one TypeScript package, `@viewportai/relay`: the relay library, the
`viewport-relay` CLI and the test helpers in `@viewportai/relay/testing`. It implements section 6 of the Viewport
wire contract, so behavior on the wire is deliberate and pinned by tests.

## Setup

Requirements: a Node release in the pinned tsup's range, `^22.18.0 || ^24.11.0 || >=26.0.0` (Node 22.18 or later on
22, 24.11 or later on 24, or 26 and later; 23 and 25 are outside it). Node 25 removed corepack, so on Node 26 or
later run `npm i -g corepack` first. pnpm runs through corepack, or a `pnpm` on your PATH when there is no corepack.
The built package itself runs on Node 22 or newer; CI runs the examples against `dist/` on Node 22.0.0.

```sh
make setup     # corepack pnpm install
make check     # lint, types, tests with coverage, build + publint + attw, contract diff (local), examples, docs
```

Single steps: `make lint`, `make types`, `make test`, `make build`, `make examples`, `make docs`, and `make fix`
to apply biome's formatting.

## Examples

Every `examples/ts/<name>/main.ts` runs with no keys and no traffic beyond loopback. `make examples` typechecks them
against `src/` and runs each one against the built `dist/` (build it first with `corepack pnpm exec tsup` or
`make build` when running it alone). To run one by hand (Node 22.6 or newer):

```sh
node --experimental-strip-types examples/ts/route-bytes/main.ts
```

A README or DESIGN fenced block whose info string is `ts example=<name>#<region>` must equal that `// #region` of the
example; `make docs` checks it, so the README never shows code that does not run.

## The wire contract

`docs/reference/wire-protocol.mdx` is a copy of the daemon's, which is the source. Change it in the daemon repo
first, then copy it here byte for byte. `make contract` is local only: with both repos side by side (`../daemon`)
it diffs them, and without `../daemon` it skips. `spec/vendor/daemon-wire.md` holds the daemon's doc at a named commit (a header,
then the file byte for byte), and `make contract-vendored`, part of `make check` and its own CI job, compares this
copy with it offline. With every contract change, refresh it from a daemon checkout whose wire doc is committed:
`scripts/refresh-daemon-wire.sh ../daemon`, then copy the doc here.

## Rules

- Conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `refactor:`, `chore:`), scoped where it helps
  (`fix(relay): ...`).
- Every behavior change has a test. Anything touching registration, admission, routing or limits gets a refusal
  or over-limit test too.
- Strict TypeScript, biome clean, coverage thresholds in `vitest.config.ts` hold.
- The relay never parses channel bodies and never logs tokens. Keep it that way.
- Writing style: direct, specific, no em dashes.

## Security

Do not open public issues for vulnerabilities. See [SECURITY.md](SECURITY.md).

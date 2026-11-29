# One task interface. `make check` runs everything in order.
# pnpm through corepack when it exists (Node 24 and earlier bundle it; on Node 25+ run `npm i -g corepack`), else a
# pnpm on PATH, else a clear error from whichever target needs it.
PNPM ?= $(shell if command -v corepack >/dev/null 2>&1; then echo "corepack pnpm"; elif command -v pnpm >/dev/null 2>&1; then echo pnpm; fi)
ifeq ($(strip $(PNPM)),)
PNPM = $(error install pnpm: npm i -g pnpm@10.34.9, or corepack (npm i -g corepack, needed on Node 25+))
endif
.PHONY: setup fix lint types test build examples examples-js docs contract contract-vendored check

setup:
	$(PNPM) install

fix:
	$(PNPM) exec biome check --write .

lint:
	$(PNPM) exec biome check .

types:
	$(PNPM) exec tsc --noEmit

test:
	$(PNPM) exec vitest run --coverage --reporter=verbose

# publint and attw on the packed tarball (pnpm pack, never npm).
build:
	$(PNPM) exec tsup
	rm -rf .pack && $(PNPM) pack --pack-destination .pack >/dev/null
	$(PNPM) exec publint .pack/*.tgz
	$(PNPM) exec attw .pack/*.tgz --profile esm-only
	rm -rf .pack

# The wire contract copy must match the daemon's (the source) when both repos sit side by side.
contract:
	@if [ -f ../daemon/docs/reference/wire-protocol.mdx ]; then \
	  diff -q ../daemon/docs/reference/wire-protocol.mdx docs/reference/wire-protocol.mdx && echo "contract: in sync with ../daemon"; \
	else echo "contract: ../daemon not present; skipped"; fi

# The same check offline, for CI: the copy must equal the body of spec/vendor/daemon-wire.md (the daemon's doc at
# the commit its header names; refresh it with scripts/refresh-daemon-wire.sh <daemon-checkout>).
# Going public: once viewportai/daemon is public at its rewritten v0.1 history, point this at the public repo
# instead: fetch https://raw.githubusercontent.com/viewportai/daemon/<sha>/docs/reference/wire-protocol.mdx at a
# pinned public sha (no token needed) and diff it the same way, or re-vendor from that public commit.
contract-vendored:
	@sed '1,/^-->$$/d' spec/vendor/daemon-wire.md | cmp -s - docs/reference/wire-protocol.mdx && \
	echo "contract: in sync with spec/vendor/daemon-wire.md ($$(sed -n 's/^commit: //p' spec/vendor/daemon-wire.md))" || \
	{ echo "contract: docs/reference/wire-protocol.mdx differs from the vendored daemon copy in spec/vendor/daemon-wire.md (refresh it with scripts/refresh-daemon-wire.sh, then copy its body here)"; exit 1; }

# The examples as plain JavaScript in .examples-js/, for running against dist/ on Node without type stripping.
examples-js:
	rm -rf .examples-js
	$(PNPM) exec esbuild examples/ts/*/main.ts --outbase=examples/ts --outdir=.examples-js --format=esm --platform=node --log-level=warning

# Every examples/ts/<name>/main.ts, typechecked against src, then run end to end against dist (keyless).
examples:
	$(PNPM) exec tsc -p examples
	node scripts/run-examples.mjs

# No em dashes, relative links resolve, README example fences match their example regions.
docs:
	node scripts/check-docs.mjs

check: lint types test build contract contract-vendored examples docs

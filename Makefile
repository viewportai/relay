# One task interface. `make check` runs everything in order.
PNPM := corepack pnpm
.PHONY: setup fix lint types test build examples examples-js docs contract contract-remote check

setup:
	$(PNPM) install

fix:
	$(PNPM) exec biome check --write .

lint:
	$(PNPM) exec biome check .

types:
	$(PNPM) exec tsc --noEmit

test:
	$(PNPM) exec vitest run --coverage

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

# The daemon's copy at a pinned commit, fetched (the repo is public; no secrets). CI runs this; bump the ref with
# every contract change. DAEMON_WIRE_URL may point elsewhere, e.g. file:// for a local check.
DAEMON_WIRE_REF := 089077a7bfd31d0dc936d4b4dde6ab183f0a94d2
DAEMON_WIRE_URL ?= https://raw.githubusercontent.com/viewportai/daemon/$(DAEMON_WIRE_REF)/docs/reference/wire-protocol.mdx
contract-remote:
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
	curl -fsSL "$(DAEMON_WIRE_URL)" -o "$$tmp" && \
	diff -q "$$tmp" docs/reference/wire-protocol.mdx >/dev/null && \
	echo "contract: in sync with viewportai/daemon@$(DAEMON_WIRE_REF)" || \
	{ echo "contract: docs/reference/wire-protocol.mdx differs from (or could not fetch) $(DAEMON_WIRE_URL)"; exit 1; }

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

check: lint types test build contract examples docs

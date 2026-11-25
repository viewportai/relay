# One task interface (FOUNDATIONS 10.2). `make check` runs everything in order.
PNPM := corepack pnpm
.PHONY: setup fix lint types test build examples docs contract check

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

examples:
	@echo "examples: none yet (docs phase); nothing to run"

docs:
	@echo "docs: snippet extraction lands with the docs phase; nothing to run"

check: lint types test build contract examples docs

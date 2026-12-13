.PHONY: build test typecheck explain docs-build docs-serve

build:
	npm run build

test:
	npm test

typecheck:
	npm run typecheck

explain:
	npm run explain:html

docs-build:
	./scripts/antora_preview.sh --build-only

docs-serve:
	./scripts/antora_preview.sh --port $${ANTORA_PORT:-8091}

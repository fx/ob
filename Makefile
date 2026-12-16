.PHONY: build static test image image-push lint typecheck

IMAGE ?= ob:dev

build:
	bun run check

static:
	bun run check:static

lint:
	bun run lint

typecheck:
	bun run typecheck

test:
	bun run test:cov

SUDO ?= sudo
image:
	$(SUDO) docker build -t $(IMAGE) .

image-push:
	$(SUDO) docker push $(IMAGE)

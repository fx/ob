# syntax=docker/dockerfile:1.7

ARG NODE_VERSION=22.23.5
ARG NODE_DIGEST=sha256:e9f565d32859f0cbfb52125eafe8be39390f24dac302dc3cdf566e8ba3ab21ee

ARG BUN_VERSION=1.4.4
ARG BUN_DIGEST=sha256:1d22548f177f4ff38e0c15baa3c2c46c6c2060ba2d1bc573bb4720b407548f1d

ARG OBSIDIAN_HEADLESS_VERSION=0.0.8

ARG GIT_SHA=dev

FROM node:${NODE_VERSION}-bookworm-slim@${NODE_DIGEST} AS node-tools
ARG OBSIDIAN_HEADLESS_VERSION

RUN npm config set prefix /opt/node-globals \
 && npm install -g --no-fund --no-audit "obsidian-headless@${OBSIDIAN_HEADLESS_VERSION}"

FROM oven/bun:${BUN_VERSION}@${BUN_DIGEST} AS bun-deps
WORKDIR /app
COPY package.json bun.lock ./
COPY test/check-natives.ts /tmp/check-natives.ts
RUN bun install --frozen-lockfile --production \
 && find node_modules/onnxruntime-node/bin -mindepth 2 -maxdepth 3 -type d \
      ! -path '*/linux' ! -path '*/linux/x64' -prune -exec rm -rf {} + \
 && rm -rf node_modules/onnxruntime-web \
 && bun /tmp/check-natives.ts node_modules

FROM oven/bun:${BUN_VERSION}@${BUN_DIGEST} AS runtime
ARG GIT_SHA

LABEL org.opencontainers.image.source="https://github.com/fx/ob" \
      org.opencontainers.image.revision="${GIT_SHA}" \
      org.opencontainers.image.description="Single-process Bun server that syncs Obsidian vaults, indexes them into LanceDB, and exposes REST + MCP." \
      org.opencontainers.image.licenses="MIT"

# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      tini \
      curl \
      ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY --from=node-tools /usr/local/bin/node /usr/local/bin/node
COPY --from=node-tools /opt/node-globals /opt/node-globals
RUN ln -s /opt/node-globals/bin/ob /usr/local/bin/ob

RUN usermod --login ob --move-home --home /home/ob bun \
 && groupmod --new-name ob bun \
 && mkdir -p /app /data /home/ob/.config/obsidian-headless \
 && chown -R 1000:1000 /app /data /home/ob

WORKDIR /app

COPY --from=bun-deps --chown=1000:1000 /app/node_modules ./node_modules

COPY --chown=1000:1000 src ./src
COPY --chown=1000:1000 package.json bun.lock ./

USER 1000:1000

EXPOSE 3000
VOLUME ["/data"]

ENV DATA_DIR=/data \
    HTTP_PORT=3000 \
    HTTP_HOST=0.0.0.0 \
    NODE_ENV=production

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD curl -fsS "http://localhost:${HTTP_PORT:-3000}/healthz" || exit 1

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "src/server.ts"]

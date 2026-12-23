# syntax=docker/dockerfile:1
# Build from the repo root:  docker build -f apps/server/Dockerfile .

FROM node:26-slim AS build
RUN npm install -g pnpm@11.29.1
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter "@game/server..."
RUN pnpm --filter @game/server build
# Production dependencies, exactly as pinned in pnpm-lock.yaml (native modules built for this base image).
RUN pnpm --filter @game/server deploy --prod --legacy /out

FROM node:26-slim AS runtime
ARG LITESTREAM_VERSION=0.5.21
ARG TARGETARCH
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
# Litestream, pinned and checksum-verified.
RUN set -eux; \
    case "${TARGETARCH:-amd64}" in amd64) A=x86_64 ;; arm64) A=arm64 ;; *) echo "unsupported arch"; exit 1 ;; esac; \
    F="litestream-${LITESTREAM_VERSION}-linux-${A}.tar.gz"; \
    BASE="https://github.com/benbjohnson/litestream/releases/download/v${LITESTREAM_VERSION}"; \
    cd /tmp && curl -fsSLO "$BASE/$F" && curl -fsSLO "$BASE/checksums.txt"; \
    grep " $F\$" checksums.txt | sha256sum -c -; \
    tar -xzf "$F" -C /usr/local/bin litestream; rm -f /tmp/*

WORKDIR /app
COPY --from=build /out/package.json ./package.json
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /repo/apps/server/dist ./dist
COPY apps/server/litestream.yml /etc/litestream.yml
COPY --chmod=755 apps/server/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

ENV NODE_ENV=production DATA_DIR=/data PORT=8080
EXPOSE 8080
# Starts as root only to fix volume ownership, then drops to `node` (see entrypoint).
ENTRYPOINT ["docker-entrypoint.sh"]

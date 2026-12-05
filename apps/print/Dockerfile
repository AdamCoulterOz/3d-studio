# syntax=docker/dockerfile:1
# Print (3D Studio's printer app) from a pinned commit of a public repo.
# REPO and DIR say where the app lives: AdamCoulterOz/3d-studio, apps/print.
# The printer engine (the bambu-printer-mcp fork) comes in as an npm dependency
# pinned to one commit in package-lock.json.
ARG NODE=node:24-bookworm-slim

FROM ${NODE} AS src
ARG REPO=AdamCoulterOz/3d-studio
ARG REF
ARG DIR=apps/print
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates wget && rm -rf /var/lib/apt/lists/*
RUN test -n "$REF" && mkdir -p /tmp/x /repo/apps/app && \
    wget -qO- "https://codeload.github.com/${REPO}/tar.gz/${REF}" | tar xz --strip-components=1 -C /tmp/x && \
    cp -a "/tmp/x/${DIR}/." /repo/apps/app/ && \
    if [ -d /tmp/x/packages ]; then cp -a /tmp/x/packages /repo/packages; else mkdir /repo/packages; fi

FROM ${NODE} AS build
# Shared packages (packages/*) build first; the app installs them as copies (.npmrc install-links).
COPY --from=src /repo/packages /repo/packages
RUN for d in /repo/packages/*/; do if [ -f "$d/package.json" ]; then (cd "$d" && npm ci) || exit 1; fi; done
WORKDIR /repo/apps/app
COPY --from=src /repo/apps/app/package.json /repo/apps/app/package-lock.json /repo/apps/app/tsconfig.json /repo/apps/app/.npmrc ./
RUN npm ci
COPY --from=src /repo/apps/app/src ./src
RUN npx tsc -p . && npm prune --omit=dev

FROM ${NODE}
# The engine's signing setup and repair compile a private counter helper (gcc);
# unzip unpacks the Handy package for signing setup; ffmpeg decodes camera
# frames; python3 runs the shared file store's lock helper.
RUN apt-get update && apt-get install -y --no-install-recommends openssl gcc libc6-dev ca-certificates python3 unzip ffmpeg \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /repo/apps/app/node_modules/ ./node_modules/
COPY --from=build /repo/apps/app/dist/ ./dist/
COPY --from=src /repo/apps/app/package.json /repo/apps/app/LICENSE ./
# Signed controls use the Bambu account session kept in /data. The Home
# Assistant token is /data/secrets/home-assistant-token (lab-app refuses a
# *_TOKEN_FILE env setting); a BAMBU_QUEUE_HA_TOKEN secret, if set, wins. The
# TUTK lock file is created once, private, because the engine needs it to exist.
RUN printf '%s\n' '#!/bin/sh' 'set -eu' 'export BAMBU_SIGNED_CLOUD_AUTH=account' \
      'unset BAMBU_SIGNED_CLOUD_BROKER BAMBU_SIGNED_CLOUD_USERNAME BAMBU_SIGNED_CLOUD_TOKEN' \
      'if [ -n "${BAMBU_QUEUE_HA_TOKEN:-}" ]; then (umask 077; printf "%s" "$BAMBU_QUEUE_HA_TOKEN" > /tmp/ha-token); export BAMBU_QUEUE_HA_TOKEN_FILE=/tmp/ha-token; elif [ -f /data/secrets/home-assistant-token ]; then export BAMBU_QUEUE_HA_TOKEN_FILE=/data/secrets/home-assistant-token; fi' \
      'unset BAMBU_QUEUE_HA_TOKEN' \
      'if [ -n "${BAMBU_TUTK_OPERATION_LOCK_FILE:-}" ]; then (umask 077; mkdir -p "$(dirname "$BAMBU_TUTK_OPERATION_LOCK_FILE")"; [ -e "$BAMBU_TUTK_OPERATION_LOCK_FILE" ] || : > "$BAMBU_TUTK_OPERATION_LOCK_FILE"); fi' \
      'exec "$@"' \
      > /usr/local/bin/print-launch && chmod 755 /usr/local/bin/print-launch
ENV NODE_ENV=production HOME=/data/home XDG_CONFIG_HOME=/data/home/.config
USER 1000:1000
EXPOSE 3000 3001
ENTRYPOINT ["/usr/local/bin/print-launch"]
CMD ["node", "dist/index.js"]

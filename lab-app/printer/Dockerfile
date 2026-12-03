# Builds bambu-printer-mcp from a pinned commit of the public repo, the same
# way as its own Dockerfile, plus a launcher.
FROM node:24-alpine AS src
ARG REF
RUN test -n "$REF" && mkdir /src && \
    wget -qO- "https://codeload.github.com/AdamCoulterOz/bambu-printer-mcp/tar.gz/${REF}" | tar xz --strip-components=1 -C /src

FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY --from=src /src/package.json /src/package-lock.json /src/tsconfig.json ./
COPY --from=src /src/patches/ ./patches/
COPY --from=src /src/scripts/install-patches.mjs ./scripts/install-patches.mjs
RUN npm ci
COPY --from=src /src/src/ ./src/
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim
# The signing setup and repair commands compile a private counter helper;
# unzip unpacks the Handy package for signing setup; ffmpeg decodes camera frames.
RUN apt-get update && apt-get install -y --no-install-recommends openssl gcc libc6-dev ca-certificates python3 unzip ffmpeg \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build /app/node_modules/ ./node_modules/
COPY --from=build /app/dist/ ./dist/
COPY --from=build /app/src/ ./src/
COPY --from=src /src/package.json /src/LICENSE /src/CONTRIBUTORS.md ./
COPY --from=src /src/scripts/install-patches.mjs /src/scripts/signing-counter.c /src/scripts/signing-setup.mjs /src/scripts/artifact-store-lock.py ./scripts/
COPY --from=src /src/patches/ ./patches/
# Signed controls use the Bambu account session kept in /data, never the old
# explicit cloud broker/username/token settings. The Home Assistant token
# is the copied /data/secrets/home-assistant-token (lab-app's validator refuses
# a *_TOKEN_FILE env setting); a BAMBU_QUEUE_HA_TOKEN secret, if set, wins. The TUTK lock file is created
# once, private, because the server needs it to exist.
RUN printf '%s\n' '#!/bin/sh' 'set -eu' 'export BAMBU_SIGNED_CLOUD_AUTH=account' \
      'unset BAMBU_SIGNED_CLOUD_BROKER BAMBU_SIGNED_CLOUD_USERNAME BAMBU_SIGNED_CLOUD_TOKEN' \
      'if [ -n "${BAMBU_QUEUE_HA_TOKEN:-}" ]; then (umask 077; printf "%s" "$BAMBU_QUEUE_HA_TOKEN" > /tmp/ha-token); export BAMBU_QUEUE_HA_TOKEN_FILE=/tmp/ha-token; elif [ -f /data/secrets/home-assistant-token ]; then export BAMBU_QUEUE_HA_TOKEN_FILE=/data/secrets/home-assistant-token; fi' \
      'unset BAMBU_QUEUE_HA_TOKEN' \
      'if [ -n "${BAMBU_TUTK_OPERATION_LOCK_FILE:-}" ]; then (umask 077; mkdir -p "$(dirname "$BAMBU_TUTK_OPERATION_LOCK_FILE")"; [ -e "$BAMBU_TUTK_OPERATION_LOCK_FILE" ] || : > "$BAMBU_TUTK_OPERATION_LOCK_FILE"); fi' \
      'exec "$@"' \
      > /usr/local/bin/printer-launch && chmod 755 /usr/local/bin/printer-launch
ENV NODE_ENV=production HOME=/data/home XDG_CONFIG_HOME=/data/home/.config
USER 1000:1000
EXPOSE 3000
ENTRYPOINT ["/usr/local/bin/printer-launch"]
CMD ["node", "dist/index.js"]

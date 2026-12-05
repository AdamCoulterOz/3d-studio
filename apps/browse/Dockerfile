# syntax=docker/dockerfile:1
# Browse (model search) from a pinned commit of a public repo. REPO and DIR say
# where the app lives: AdamCoulterOz/3d-studio, apps/browse. The live app still
# builds the old AdamCoulterOz/model-search-mcp repo at its root until it moves.
ARG NODE=node:24-alpine

FROM ${NODE} AS src
ARG REPO=AdamCoulterOz/3d-studio
ARG REF
ARG DIR=apps/browse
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
ENV NODE_ENV=production \
    MCP_HTTP_HOST=0.0.0.0 MCP_HTTP_PORT=3000 MCP_HTTP_PATH=/mcp \
    WEB_HOST=0.0.0.0 WEB_PORT=3001 \
    MODEL_SEARCH_STATE_DIR=/data
WORKDIR /app
COPY --from=build /repo/apps/app/node_modules ./node_modules
COPY --from=build /repo/apps/app/dist ./dist
COPY --from=src /repo/apps/app/package.json ./
COPY --from=src /repo/apps/app/public ./public
USER 1000:1000
EXPOSE 3000 3001
CMD ["node", "dist/index.js"]

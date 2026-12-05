# syntax=docker/dockerfile:1
# Workspace (3D Studio's shared workspaces) from a pinned commit of a public repo.
# REPO and DIR say where the app lives: AdamCoulterOz/3d-studio, apps/workspace.
ARG NODE=node:24-alpine

FROM ${NODE} AS src
ARG REPO=AdamCoulterOz/3d-studio
ARG REF
ARG DIR=apps/workspace
RUN test -n "$REF" && mkdir /tmp/x /src && \
    wget -qO- "https://codeload.github.com/${REPO}/tar.gz/${REF}" | tar xz --strip-components=1 -C /tmp/x && \
    cp -a "/tmp/x/${DIR}/." /src/

FROM ${NODE} AS build
WORKDIR /app
COPY --from=src /src/package.json /src/package-lock.json /src/tsconfig.json ./
RUN npm ci
COPY --from=src /src/src ./src
RUN npx tsc -p . && npm prune --omit=dev

FROM ${NODE}
ENV NODE_ENV=production \
    WORKSPACE_ROOT=/shares/workspaces WORKSPACE_UPLOAD_DIR=/data/incoming \
    MCP_HTTP_PORT=3000 MCP_HTTP_PATH=/mcp WEB_PORT=3001
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=src /src/package.json ./
COPY --from=src /src/public ./public
USER 1000:1000
EXPOSE 3000 3001
CMD ["node", "dist/index.js"]

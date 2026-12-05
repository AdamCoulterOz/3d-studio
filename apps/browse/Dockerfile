# syntax=docker/dockerfile:1
# Browse (model search) from a pinned commit of a public repo. REPO and DIR say
# where the app lives: AdamCoulterOz/3d-studio, apps/browse. The live app still
# builds the old AdamCoulterOz/model-search-mcp repo at its root until it moves.
FROM node:24-alpine AS src
ARG REPO=AdamCoulterOz/3d-studio
ARG REF
ARG DIR=apps/browse
RUN test -n "$REF" && mkdir /tmp/x /src && \
    wget -qO- "https://codeload.github.com/${REPO}/tar.gz/${REF}" | tar xz --strip-components=1 -C /tmp/x && \
    cp -a "/tmp/x/${DIR}/." /src/

FROM node:24-alpine AS build
WORKDIR /app
COPY --from=src /src/package.json /src/package-lock.json /src/tsconfig.json ./
RUN npm ci
COPY --from=src /src/src ./src
RUN npx tsc -p . && npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production \
    MCP_HTTP_HOST=0.0.0.0 MCP_HTTP_PORT=3000 MCP_HTTP_PATH=/mcp \
    WEB_HOST=0.0.0.0 WEB_PORT=3001 \
    MODEL_SEARCH_STATE_DIR=/data
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY --from=src /src/package.json ./
COPY --from=src /src/public ./public
USER 1000:1000
EXPOSE 3000 3001
CMD ["node", "dist/index.js"]

# syntax=docker/dockerfile:1
# Builds model-search-mcp from a pinned commit of the public repo.
FROM node:24-alpine AS src
ARG REF
RUN test -n "$REF" && mkdir /src && \
    wget -qO- "https://codeload.github.com/AdamCoulterOz/model-search-mcp/tar.gz/${REF}" | tar xz --strip-components=1 -C /src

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

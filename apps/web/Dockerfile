# syntax=docker/dockerfile:1
# 3D Studio's web app from a pinned commit of a public repo.
# REPO and DIR say where the app lives: AdamCoulterOz/3d-studio, apps/web.
ARG NODE=node:24-alpine

FROM ${NODE} AS build
ARG REPO=AdamCoulterOz/3d-studio
ARG REF
ARG DIR=apps/web
RUN test -n "$REF" && mkdir -p /tmp/x /app && \
    wget -qO- "https://codeload.github.com/${REPO}/tar.gz/${REF}" | tar xz --strip-components=1 -C /tmp/x && \
    cp -a "/tmp/x/${DIR}/." /app/
WORKDIR /app
RUN npm ci && npx tsc -p . && npm prune --omit=dev

FROM ${NODE}
ENV NODE_ENV=production WEB_PORT=3001 WEB_HOST=0.0.0.0
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/public ./public
COPY --from=build /app/package.json ./
USER 1000:1000
EXPOSE 3001
CMD ["node", "dist/index.js"]

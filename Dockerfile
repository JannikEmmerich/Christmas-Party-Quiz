# syntax=docker/dockerfile:1
#
# Christmas quiz - small multi-arch image (linux/amd64 + linux/arm64).
#
#   docker build -t christmas-quiz .
#   docker buildx build --platform linux/amd64,linux/arm64 -t <registry>/christmas-quiz:latest --push .

ARG NODE_VERSION=24-alpine

# ---- Stage 1: production dependencies ---------------------------------------------
# All dependencies are pure JavaScript, so node_modules is platform independent:
# this stage runs on the build machine's native platform ($BUILDPLATFORM), which
# keeps multi-arch builds fast (no npm install under QEMU emulation).
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force

# ---- Stage 2: runtime ----------------------------------------------------------------
FROM node:${NODE_VERSION} AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

# Application files stay owned by root (read-only for the app user).
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY migrations ./migrations
COPY seed ./seed
COPY sounds ./sounds

# Run as the unprivileged "node" user that ships with the official image.
USER node
EXPOSE 3000

# /health also checks the database connection. busybox wget is part of alpine.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/health" || exit 1

CMD ["node", "src/server.js"]

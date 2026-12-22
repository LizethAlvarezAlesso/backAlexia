# syntax=docker/dockerfile:1.7
#
# Production image for the API. Multi-stage:
#   base       Node.js LTS + pinned pnpm
#   build      all dependencies, compiles TypeScript
#   prod-deps  production dependencies only
#   runtime    compiled code + production dependencies, non-root, no build tools
#
# The same image runs three processes (ADR-017), each with its own command:
#   API         default command (dist/main.js)
#   worker      `node --enable-source-maps dist/worker.js` (no HTTP listener; disable the
#               HEALTHCHECK below for it)
#   migrations  `node dist/migrate.js`, as a separate job: never from every replica at startup.

ARG NODE_VERSION=26.15.0
ARG PNPM_VERSION=12.29.0

FROM node:${NODE_VERSION}-trixie-slim AS base
ARG PNPM_VERSION
ENV PNPM_HOME=/pnpm \
    CI=true
ENV PATH="${PNPM_HOME}:${PATH}"
# Node.js 25+ no longer bundles Corepack, so pnpm is installed at the exact version of package.json.
RUN npm install --global "pnpm@${PNPM_VERSION}" && npm cache clean --force
WORKDIR /app

FROM base AS build
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build

FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:${NODE_VERSION}-trixie-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000
WORKDIR /app

COPY --chown=node:node package.json ./
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node drizzle ./drizzle

# The official image ships an unprivileged "node" user (uid 1000).
USER node
EXPOSE 3000

# Container Apps uses its own probes (/health/live, /health/ready); this one serves `docker run`
# and Docker Compose.
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# Node is PID 1 and handles SIGTERM/SIGINT itself (src/bootstrap/shutdown.ts).
CMD ["node", "--enable-source-maps", "dist/main.js"]

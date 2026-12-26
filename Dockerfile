FROM node:26-alpine AS builder

WORKDIR /app

ARG GIT_COMMIT=""
ENV GIT_COMMIT=$GIT_COMMIT

COPY package*.json ./
RUN npm ci

COPY . .

RUN npm run build:server

WORKDIR /app/dashboard
COPY dashboard/package*.json ./
RUN npm ci
COPY dashboard/ .
RUN npm run build

# ─── Production image ───────────────────────────────────
FROM node:26-alpine AS production

WORKDIR /app

ARG GIT_COMMIT=""
ENV GIT_COMMIT=$GIT_COMMIT

COPY --chown=node:node package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --chown=node:node --from=builder /app/dist ./dist
COPY --chown=node:node --from=builder /app/dashboard/dist ./dashboard/dist
COPY --chown=node:node --from=builder /app/scripts/reset-password.mjs ./scripts/reset-password.mjs
COPY --chown=node:node --from=builder /app/scripts/create-org-admin.mjs ./scripts/create-org-admin.mjs
COPY --chown=node:node --from=builder /app/scripts/set-site-admin.mjs ./scripts/set-site-admin.mjs

# curl is for in-container debugging (health checks, ingest, peer services).
RUN apk add --no-cache curl

# Ensure default spool path is writable by non-root user `node` (uid/gid 1000)
RUN mkdir -p /app/spool/pending /app/spool/rejected /app/spool/recycle-bin /app/spool/.tmp \
  && chown -R node:node /app

USER node

EXPOSE 9090

CMD ["node", "dist/index.js", "start"]

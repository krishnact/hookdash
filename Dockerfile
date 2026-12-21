FROM node:20-alpine AS builder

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
FROM node:20-alpine AS production

WORKDIR /app

ARG GIT_COMMIT=""
ENV GIT_COMMIT=$GIT_COMMIT

COPY package*.json ./
RUN npm ci --omit=dev

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/dashboard/dist ./dashboard/dist

EXPOSE 9090

CMD ["node", "dist/index.js", "start"]

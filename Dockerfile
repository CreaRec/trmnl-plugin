# syntax=docker/dockerfile:1

FROM node:22-alpine AS deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci

FROM node:22-alpine AS prod-deps
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json ./
RUN npm ci --omit=dev \
  && apk del python3 make g++

FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json ./
COPY src/ ./src/
RUN npm run build

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=8799
ENV STUDIO_LAYOUT_PATH=/app/data/studio-layout.json
ENV LIST_DB_PATH=/app/data/list.db
ENV LIST_LABEL=Shopping
RUN apk add --no-cache wget curl \
  && mkdir -p /app/data /data \
  && chown node:node /app/data /data
COPY package.json ./
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY studio/ ./studio/
USER node
EXPOSE 8799
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q --spider http://127.0.0.1:8799/health || exit 1
CMD ["node", "dist/index.js"]

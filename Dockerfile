# Multi-stage Dockerfile for Google Cloud Run / Node.js 22 deployment
FROM node:22-slim AS builder
WORKDIR /app

COPY package.json ./
RUN npm install --no-audit --no-fund

COPY index.html vite.config.ts tsconfig.json firebase-applet-config.json ./
COPY public ./public
COPY src ./src
RUN npm run build

FROM node:22-slim AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY --from=builder /app/dist ./dist
COPY server.ts firebase-applet-config.json ./
COPY server ./server
COPY src/types ./src/types
COPY src/lib ./src/lib

RUN mkdir -p /app/.server-uploads /app/.server-vault && chown -R node:node /app

USER node
EXPOSE 8080

CMD ["node", "server.ts"]

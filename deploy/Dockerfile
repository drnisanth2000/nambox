# NamBox server + web client image (ticket F2, #71).
# Builds for linux/amd64 and linux/arm64 (Oracle Cloud Arm64 VPS).

FROM node:22-slim AS web-build
WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
ENV VITE_API=http
RUN npm run build

FROM node:22-slim AS server-build
WORKDIR /app
COPY server/package.json server/package-lock.json ./server/
COPY web/package.json web/package-lock.json ./web/
RUN cd server && npm ci && cd ../web && npm ci
COPY server/ ./server/
COPY web/ ./web/
RUN cd server && npm run build && npm prune --omit=dev

FROM node:22-slim AS runtime
ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    NAMBOX_STATIC_DIR=/app/web/dist

WORKDIR /app
COPY --from=server-build /app/server/package.json ./server/package.json
COPY --from=server-build /app/server/node_modules ./server/node_modules
COPY --from=server-build /app/server/dist ./server/dist
COPY --from=server-build /app/server/drizzle ./server/drizzle
COPY --from=web-build /app/web/dist ./web/dist

RUN mkdir -p /data/staged_attachments && chown -R node:node /data/staged_attachments

USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=10s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || '3000') + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
CMD ["node", "server/dist/server/src/server.js"]

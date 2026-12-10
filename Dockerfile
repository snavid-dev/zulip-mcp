# syntax=docker/dockerfile:1.7
# ---- build: typecheck, test, bundle into two self-contained files ----
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json esbuild.config.mjs vitest.config.ts biome.json ./
COPY src ./src
COPY test ./test
RUN npx tsc --noEmit && npx vitest run && node esbuild.config.mjs

# ---- runtime: plain Alpine + the node binary + two bundled .mjs files ----
# (no npm, no yarn, no corepack, no node_modules)
FROM alpine:3.22
RUN apk add --no-cache libstdc++ libgcc tini \
 && addgroup -g 1000 node && adduser -u 1000 -G node -s /sbin/nologin -D node \
 && mkdir -p /data && chown node:node /data && chmod 700 /data
COPY --from=build /usr/local/bin/node /usr/local/bin/node
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/data
WORKDIR /app
COPY --from=build /app/dist ./dist
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "--max-old-space-size=96", "--disable-warning=ExperimentalWarning", "dist/server.mjs"]

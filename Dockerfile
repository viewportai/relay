FROM node:22-alpine AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsup.config.ts ./
COPY src ./src
RUN pnpm exec tsup && pnpm prune --prod

FROM node:22-alpine AS runtime
LABEL org.opencontainers.image.source="https://github.com/viewportai/relay"
LABEL org.opencontainers.image.description="Viewport Relay: routes daemons to viewers (wire contract v1)"
LABEL org.opencontainers.image.licenses="Apache-2.0"
WORKDIR /app
ENV NODE_ENV=production
ENV VIEWPORT_RELAY_HOST=0.0.0.0
ENV VIEWPORT_RELAY_PORT=7072
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --chown=node:node package.json ./
EXPOSE 7072
# Follows the TLS setting: https (self-signed allowed, it is the relay's own cert) when VIEWPORT_RELAY_TLS_CERT is set.
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD node -e "const m=require(process.env.VIEWPORT_RELAY_TLS_CERT?'node:https':'node:http');m.get({host:'127.0.0.1',port:process.env.VIEWPORT_RELAY_PORT,path:'/health',rejectUnauthorized:false,timeout:2500},r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1)).on('timeout',()=>process.exit(1))"
USER node
# Needs VIEWPORT_RELAY_TOKEN (or DAEMON_TOKENS / VIEWER_TOKENS) and VIEWPORT_RELAY_PUBLIC_URL.
CMD ["node", "dist/bin.js"]

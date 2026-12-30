# The relay on Node.js with PostgreSQL. See docs/container-deployment.md.
# Keep the version in step with mise.toml.
#
# The first two stages run on the builder's own platform: what they make is only
# JavaScript, the same for every platform. A dependency with native code would
# change that.
FROM --platform=$BUILDPLATFORM node:22.23.4-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.base.json tsconfig.node.json ./
COPY src ./src
RUN npm run build:node

FROM --platform=$BUILDPLATFORM node:22.23.4-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:22.23.4-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist-node ./dist-node
COPY package.json LICENSE ./
# The image's user "node", as a number so that runtimes can see it isn't root.
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT || 8080}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "/app/dist-node/adapters/node/main.js"]
CMD ["serve"]

FROM oven/bun:1.4 AS deps
WORKDIR /app
COPY . .
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile

FROM oven/bun:1.4-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app /app
WORKDIR /app/apps/server
USER bun
EXPOSE 3000
CMD ["bun", "src/index.ts"]

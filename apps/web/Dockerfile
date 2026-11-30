FROM node:26-slim AS build
COPY --from=oven/bun:1.4 /usr/local/bin/bun /usr/local/bin/bun
WORKDIR /app
COPY . .
RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile
ARG PUBLIC_SERVER_URL
ARG ORIGIN=http://localhost:3001
ENV PUBLIC_SERVER_URL=${PUBLIC_SERVER_URL} ORIGIN=${ORIGIN} NODE_ENV=production
RUN cd apps/web && bun run build

FROM node:26-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001
COPY --from=build /app /app
WORKDIR /app/apps/web
USER node
EXPOSE 3001
CMD ["node", "build/index.js"]

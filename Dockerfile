FROM oven/bun:1-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f AS build
WORKDIR /app
COPY package.json bun.lock* ./
RUN bun install
COPY . .
RUN bun run build

FROM oven/bun:1-alpine@sha256:d888c0ae6c86d7866ff10c5aafdd9077b36aee6455b33dd270fb93c0dd5cef6f
# git: the commit log reads the bare repos mounted at /git (phase 5).
RUN apk add --no-cache git
WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
# server/ imports the policy validator it shares with the browser.
COPY --from=build /app/src/schedulePolicy.ts ./src/schedulePolicy.ts
COPY --from=build /app/node_modules ./node_modules
COPY package.json ./

EXPOSE 8893
USER 1000:1000
CMD ["bun", "run", "server/index.ts"]

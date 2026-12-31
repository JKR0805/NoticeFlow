# NoticeFlow API. Build from the repository root:  docker build -f services/api/Dockerfile -t noticeflow-api .
FROM node:22-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/schemas/package.json packages/schemas/
COPY services/api/package.json services/api/
RUN pnpm install --frozen-lockfile --prod --filter @noticeflow/api...

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app ./
COPY tsconfig.base.json ./
COPY packages/schemas packages/schemas
COPY services/api services/api
ARG GIT_SHA=dev
ENV GIT_SHA=$GIT_SHA
WORKDIR /app/services/api
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Node is PID 1 (no pnpm or shell in between), so it receives SIGTERM and can shut down cleanly.
CMD ["node", "--import", "tsx", "src/server.ts"]

# The public demo: web app and API in one image, one URL, no credentials except its own database.
#   docker build -f deploy/demo.Dockerfile -t noticeflow-demo .
FROM node:22-slim AS web
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json apps/web/
RUN PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 pnpm install --frozen-lockfile --filter @noticeflow/web...
COPY tsconfig.base.json ./
COPY apps/web apps/web
ENV VITE_DEMO_MODE=true
RUN pnpm --filter @noticeflow/web build

FROM node:22-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/schemas/package.json packages/schemas/
COPY services/api/package.json services/api/
RUN pnpm install --frozen-lockfile --prod --filter @noticeflow/api...

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production DEMO_MODE=true
COPY --from=deps /app ./
COPY tsconfig.base.json ./
COPY packages/schemas packages/schemas
COPY services/api services/api
COPY --from=web /app/apps/web/dist apps/web/dist
ARG GIT_SHA=dev
ENV GIT_SHA=$GIT_SHA
WORKDIR /app/services/api
USER node
EXPOSE 4000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||4000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--import", "tsx", "src/server.ts"]

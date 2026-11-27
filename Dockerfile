# One build stage for the whole monorepo, then two runtime targets:
#   app - api, worker and the one-shot migrate service (different commands)
#   web - the built React app served by nginx
FROM node:22-slim AS base
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    TURBO_TELEMETRY_DISABLED=1
# pnpm comes from corepack at the exact version pinned in package.json.
RUN corepack enable
WORKDIR /app

FROM base AS build
# Manifests first, so the dependency layer stays cached when only code changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/extraction/package.json packages/extraction/
COPY packages/llm/package.json packages/llm/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm turbo run build

# Keeps the repo layout (packages read ../migrations and the fixtures folder
# relative to themselves). Dev dependencies are not pruned: simpler, at the
# cost of a larger image.
FROM build AS app
ENV NODE_ENV=production
USER node

FROM nginx:1.27-alpine AS web
COPY apps/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/web/dist /usr/share/nginx/html

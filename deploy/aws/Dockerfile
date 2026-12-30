# SentinelVoice service image (decision 0023 B). Build from the repository root:
#   docker build -f deploy/aws/Dockerfile -t sentinelvoice:local .
# The same image runs the voice and admin servers (dist/src/server/main.js), the ticket receiver
# (dist/scripts/dev/ticket-receiver.js) and the seed script (dist/scripts/dev/seed-demo-tenant.js).
# No secrets are built in: settings come from the env file at run time. Base image pinned by tag and index digest
# (Docker Hub, read 2026-12-29; DEPENDENCIES.md).
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY db/migrations ./db/migrations
COPY fixtures ./fixtures
COPY contracts ./contracts
COPY src/admin/web/static ./src/admin/web/static
USER node
CMD ["node", "dist/src/server/main.js"]

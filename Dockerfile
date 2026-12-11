# BrainOS engine image for the always-on Fly.io host (owner decision 2026-12-11).
# Runs the existing single Node process with SQLite on a persistent volume. PAPER only; LIVE stays locked.
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY . .
RUN npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    MIA_HOST=0.0.0.0 \
    MIA_PORT=8080 \
    MIA_DATA_DIR=/data
WORKDIR /app
COPY --from=build /app /app
EXPOSE 8080
CMD ["npm", "start"]
